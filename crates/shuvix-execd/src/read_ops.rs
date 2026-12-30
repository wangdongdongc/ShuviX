//! Execution-plane `read` primitives (`fs.read_text` and `fs.read_image`).
//!
//! Keeps computation next to data so remote / Docker / Unkernel sessions never ship raw
//! multi-megabyte source files or 4K screenshots back to the control plane just to paginate,
//! sniff encodings, or downscale images.

use crate::fs_ops::resolve_execd_path;
use crate::protocol::SepError;
use chardetng::EncodingDetector;
use encoding_rs::{Encoding, UTF_16BE, UTF_16LE, UTF_8};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{ColorType, ImageEncoder, ImageFormat, ImageReader};
use serde::{Deserialize, Serialize};
use std::borrow::Cow;
use std::fs::File;
use std::io::{self, Cursor, Read, Seek, SeekFrom};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};

const TEXT_SAMPLE_MAX_BYTES: usize = 64 * 1024;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;
const DEFAULT_MAX_LINES: usize = 2000;
const DEFAULT_MAX_BYTES: usize = 50 * 1024;
const DEFAULT_MAX_LINE_CHARS: usize = 2000;
/// When `limit` is reached on a huge file, cap trailing line-counting scan at 8 MiB so
/// opening line 1..50 of a 500 MiB log returns immediately without reading the whole file.
const LINE_COUNT_SCAN_CAP_BYTES: u64 = 8 * 1024 * 1024;

const MAX_MIXED_CONTROL_RATIO: f64 = 0.05;
const MAX_MIXED_REPLACEMENT_RATIO: f64 = 0.02;
const UTF16_MIN_SKEWED_NUL_RATIO: f64 = 0.2;
const UTF16_MAX_OPPOSITE_NUL_RATIO: f64 = 0.05;
const UTF16_MIN_NUL_SKEW_FACTOR: f64 = 4.0;

const DEFAULT_MAX_IMAGE_WIDTH: u32 = 1024;
const DEFAULT_MAX_IMAGE_BYTES: usize = 1024 * 1024;
const DEFAULT_MIN_TOKEN_SAVING_RATIO: f64 = 0.15;
const MAX_RAW_IMAGE_READ_BYTES: u64 = 64 * 1024 * 1024;
const PROVIDER_MAX_LONG_EDGE: f64 = 1568.0;
const PROVIDER_MAX_PIXELS: f64 = 1_150_000.0;
const JPEG_QUALITY_STEPS: &[u8] = &[85, 75, 65, 55];
const EXTRA_DOWNSCALE_STEPS: &[f64] = &[1.0, 0.75, 0.5];

fn io_err_to_sep(e: io::Error) -> SepError {
    let code = match e.kind() {
        io::ErrorKind::NotFound => "ENOENT",
        io::ErrorKind::PermissionDenied => "EACCES",
        io::ErrorKind::AlreadyExists => "EEXIST",
        io::ErrorKind::InvalidInput => "EINVAL",
        io::ErrorKind::IsADirectory => "EISDIR",
        _ => "EIO",
    };
    let mut err = SepError::new(code, e.to_string());
    err.os_errno = e.raw_os_error();
    err
}

// ---------------------------------------------------------------------------
// fs.read_text
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ReadTextParams {
    pub path: String,
    pub offset: Option<usize>,
    pub limit: Option<usize>,
    pub max_bytes: Option<usize>,
    pub max_line_chars: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct ReadTextResult {
    /// `"text"` or `"binary"`
    pub kind: String,
    pub file_size: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub header_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub escaped_control_chars: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub lines: Vec<String>,
    pub offset: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total_lines: Option<usize>,
    pub truncated_by_bytes: bool,
    pub has_more_lines: bool,
}

#[inline]
fn is_disallowed_control_cp(cp: u32) -> bool {
    cp == 0
        || (cp < 0x20 && cp != 0x09 && cp != 0x0a && cp != 0x0d && cp != 0x1b)
        || (0x7f..=0x9f).contains(&cp)
}

fn escape_disallowed_controls(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut changed = false;
    for ch in text.chars() {
        let cp = ch as u32;
        if is_disallowed_control_cp(cp) {
            changed = true;
            if cp == 0 {
                out.push_str("\\0");
            } else {
                use std::fmt::Write;
                let _ = write!(&mut out, "\\x{cp:02x}");
            }
        } else {
            out.push(ch);
        }
    }
    if changed {
        out
    } else {
        text.to_string()
    }
}

fn escape_disallowed_controls_if_needed(text: &str) -> (Cow<'_, str>, bool) {
    if !text.chars().any(|ch| is_disallowed_control_cp(ch as u32)) {
        return (Cow::Borrowed(text), false);
    }
    (Cow::Owned(escape_disallowed_controls(text)), true)
}

fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

fn truncate_line(line: &str, max_chars: usize) -> String {
    if max_chars == 0 {
        return line.to_string();
    }
    // Count UTF-16 code units (matching JS String.length / substring semantics).
    let mut utf16_len = 0usize;
    let mut cut_byte = None;
    for (byte_idx, ch) in line.char_indices() {
        let units = ch.len_utf16();
        if utf16_len + units > max_chars {
            cut_byte = Some(byte_idx);
            break;
        }
        utf16_len += units;
    }
    if let Some(byte_idx) = cut_byte {
        format!(
            "{}... (line truncated to {max_chars} chars)",
            &line[..byte_idx]
        )
    } else {
        line.to_string()
    }
}

#[derive(Debug, Clone, Copy)]
struct DecodedQuality {
    control_count: usize,
    replacement_count: usize,
    control_ratio: f64,
    replacement_ratio: f64,
}

fn inspect_decoded_text(text: &str) -> DecodedQuality {
    let mut control_count = 0usize;
    let mut replacement_count = 0usize;
    let mut total_units = 0usize;
    for ch in text.chars() {
        let cp = ch as u32;
        total_units += ch.len_utf16();
        if is_disallowed_control_cp(cp) {
            control_count += 1;
        }
        if cp == 0xfffd {
            replacement_count += 1;
        }
    }
    let denom = total_units.max(1) as f64;
    DecodedQuality {
        control_count,
        replacement_count,
        control_ratio: control_count as f64 / denom,
        replacement_ratio: replacement_count as f64 / denom,
    }
}

#[derive(Debug, Clone)]
struct TextDetectionPlan {
    encoding: &'static Encoding,
    label: String,
    bom_skip: usize,
    escaped_control_chars: bool,
    header_note: Option<String>,
}

fn build_plan(
    encoding: &'static Encoding,
    label: &str,
    bom_skip: usize,
    quality: DecodedQuality,
    always_show_encoding: bool,
    check_replacements: bool,
) -> Option<TextDetectionPlan> {
    if quality.control_ratio > MAX_MIXED_CONTROL_RATIO {
        return None;
    }
    if check_replacements && quality.replacement_ratio > MAX_MIXED_REPLACEMENT_RATIO {
        return None;
    }
    let escaped = quality.control_count > 0;
    let replaced = check_replacements && quality.replacement_count > 0;
    let mut notes: Vec<String> = Vec::new();
    if always_show_encoding || escaped || replaced {
        notes.push(label.to_string());
    }
    if escaped || replaced {
        let mut repairs: Vec<&str> = Vec::new();
        if replaced {
            repairs.push("invalid sequences replaced with U+FFFD");
        }
        if escaped {
            repairs.push("control characters escaped");
        }
        notes.push(format!("mixed text ({})", repairs.join("; ")));
    }
    let header_note = if notes.is_empty() {
        None
    } else {
        Some(notes.join("; "))
    };
    Some(TextDetectionPlan {
        encoding,
        label: label.to_string(),
        bom_skip,
        escaped_control_chars: escaped,
        header_note,
    })
}

fn bom_encoding(sample: &[u8]) -> Option<(&'static Encoding, &'static str, usize)> {
    if sample.len() >= 3 && sample[0] == 0xef && sample[1] == 0xbb && sample[2] == 0xbf {
        return Some((UTF_8, "UTF-8", 3));
    }
    if sample.len() >= 2 && sample[0] == 0xff && sample[1] == 0xfe {
        return Some((UTF_16LE, "UTF-16LE", 2));
    }
    if sample.len() >= 2 && sample[0] == 0xfe && sample[1] == 0xff {
        return Some((UTF_16BE, "UTF-16BE", 2));
    }
    None
}

fn utf16_from_nul_distribution(sample: &[u8]) -> Option<(&'static Encoding, &'static str)> {
    let pairs = sample.len() / 2;
    if pairs == 0 {
        return None;
    }
    let mut even_nuls = 0usize;
    let mut odd_nuls = 0usize;
    for i in 0..(pairs * 2) {
        if sample[i] != 0 {
            continue;
        }
        if i % 2 == 0 {
            even_nuls += 1;
        } else {
            odd_nuls += 1;
        }
    }
    let even_ratio = even_nuls as f64 / pairs as f64;
    let odd_ratio = odd_nuls as f64 / pairs as f64;
    if odd_ratio >= UTF16_MIN_SKEWED_NUL_RATIO
        && even_ratio <= UTF16_MAX_OPPOSITE_NUL_RATIO
        && odd_ratio >= even_ratio * UTF16_MIN_NUL_SKEW_FACTOR
    {
        return Some((UTF_16LE, "UTF-16LE"));
    }
    if even_ratio >= UTF16_MIN_SKEWED_NUL_RATIO
        && odd_ratio <= UTF16_MAX_OPPOSITE_NUL_RATIO
        && even_ratio >= odd_ratio * UTF16_MIN_NUL_SKEW_FACTOR
    {
        return Some((UTF_16BE, "UTF-16BE"));
    }
    None
}

/// Strict UTF-16 decode of a sample (rejects lone surrogates and odd-length non-prefix inputs).
fn decode_utf16_strict(sample: &[u8], be: bool, is_prefix: bool) -> Option<String> {
    if !is_prefix && sample.len() % 2 != 0 {
        return None;
    }
    let usable = sample.len() & !1;
    let mut units = Vec::with_capacity(usable / 2);
    for chunk in sample[..usable].chunks_exact(2) {
        let u = if be {
            u16::from_be_bytes([chunk[0], chunk[1]])
        } else {
            u16::from_le_bytes([chunk[0], chunk[1]])
        };
        units.push(u);
    }
    // If this is a prefix and the final unit is a high surrogate, drop it so we don't
    // misclassify a split surrogate pair at the 64 KiB boundary as invalid.
    if is_prefix {
        if let Some(&last) = units.last() {
            if (0xd800..=0xdbff).contains(&last) {
                units.pop();
            }
        }
    }
    String::from_utf16(&units).ok()
}

fn is_unlikely_utf16_char(ch: char) -> bool {
    let cp = ch as u32;
    // Private Use Areas & non-characters
    (0xe000..=0xf8ff).contains(&cp)
        || (0xf0000..=0xffffd).contains(&cp)
        || (0x100000..=0x10fffd).contains(&cp)
        || (0xfdd0..=0xfdef).contains(&cp)
        || (cp & 0xfffe) == 0xfffe
}

fn utf16_text_score(text: &str) -> f64 {
    let mut score = 0.0f64;
    let mut len = 0usize;
    for ch in text.chars() {
        len += 1;
        let cp = ch as u32;
        if cp == 0x0a || cp == 0x0d {
            score += 8.0;
        } else if cp == 0x09 || cp == 0x20 {
            score += 2.0;
        } else if (0x3400..=0x9fff).contains(&cp)
            || (0xac00..=0xd7af).contains(&cp)
            || (0x3040..=0x30ff).contains(&cp)
        {
            score += 2.0;
        } else if ch.is_alphanumeric() || ch.is_ascii_punctuation() {
            score += 1.0;
        } else if is_unlikely_utf16_char(ch) {
            score -= 4.0;
        }
    }
    if len == 0 {
        f64::NEG_INFINITY
    } else {
        score / len as f64
    }
}

fn fallback_utf16_plan(sample: &[u8], is_prefix: bool) -> Option<TextDetectionPlan> {
    let mut candidates: Vec<(f64, TextDetectionPlan)> = Vec::new();
    for (enc, label, be) in [(UTF_16LE, "UTF-16LE", false), (UTF_16BE, "UTF-16BE", true)] {
        if let Some(text) = decode_utf16_strict(sample, be, is_prefix) {
            if text.chars().any(is_unlikely_utf16_char) {
                continue;
            }
            let quality = inspect_decoded_text(&text);
            if let Some(plan) = build_plan(enc, label, 0, quality, true, false) {
                let score = utf16_text_score(&text);
                if score > 0.0 {
                    candidates.push((score, plan));
                }
            }
        }
    }
    candidates.sort_by(|a, b| b.0.total_cmp(&a.0));
    if candidates.is_empty() {
        return None;
    }
    if candidates.len() > 1 && (candidates[0].0 - candidates[1].0).abs() < f64::EPSILON {
        return None;
    }
    Some(candidates.remove(0).1)
}

fn decode_sample_with_encoding(enc: &'static Encoding, sample: &[u8], is_prefix: bool) -> String {
    let mut decoder = enc.new_decoder_without_bom_handling();
    let mut out = String::with_capacity(sample.len());
    let mut buf = vec![0u8; sample.len().saturating_mul(4).max(256)];
    let mut offset = 0usize;
    loop {
        let (res, read, written, _) =
            decoder.decode_to_utf8(&sample[offset..], &mut buf, !is_prefix);
        offset += read;
        if written > 0 {
            if let Ok(s) = std::str::from_utf8(&buf[..written]) {
                out.push_str(s);
            }
        }
        if matches!(res, encoding_rs::CoderResult::InputEmpty) {
            break;
        }
        if read == 0 && written == 0 {
            break;
        }
    }
    out
}

fn canonical_encoding_label(enc: &'static Encoding) -> String {
    match enc.name() {
        "UTF-8" => "UTF-8".into(),
        "UTF-16LE" => "UTF-16LE".into(),
        "UTF-16BE" => "UTF-16BE".into(),
        "gb18030" => "GB18030".into(),
        "GBK" => "GBK".into(),
        other => other.to_string(),
    }
}

fn detect_text_plan(sample: &[u8], is_prefix: bool) -> Option<TextDetectionPlan> {
    // 1. BOM
    if let Some((enc, label, bom_skip)) = bom_encoding(sample) {
        let body = &sample[bom_skip..];
        let text = decode_sample_with_encoding(enc, body, is_prefix);
        let quality = inspect_decoded_text(&text);
        return build_plan(enc, label, bom_skip, quality, label != "UTF-8", true);
    }

    // 2. UTF-16 NUL distribution
    if let Some((enc, label)) = utf16_from_nul_distribution(sample) {
        let be = enc == UTF_16BE;
        if let Some(text) = decode_utf16_strict(sample, be, is_prefix) {
            let quality = inspect_decoded_text(&text);
            if let Some(plan) = build_plan(enc, label, 0, quality, true, false) {
                return Some(plan);
            }
        }
    }

    // 3. Strict UTF-8 (allowing an incomplete trailing sequence at prefix boundary)
    let strict_utf8 = match std::str::from_utf8(sample) {
        Ok(s) => Some(s),
        Err(e) if is_prefix && e.error_len().is_none() => {
            std::str::from_utf8(&sample[..e.valid_up_to()]).ok()
        }
        Err(_) => None,
    };
    if let Some(text) = strict_utf8 {
        let quality = inspect_decoded_text(text);
        return build_plan(UTF_8, "UTF-8", 0, quality, false, false);
    }

    // 4. UTF-16 fallback (CJK/emoji without NUL skew)
    if let Some(plan) = fallback_utf16_plan(sample, is_prefix) {
        return Some(plan);
    }

    // 5. Mixed UTF-8 (small number of invalid sequences <= 2%)
    let mixed_utf8 = decode_sample_with_encoding(UTF_8, sample, is_prefix);
    let mixed_quality = inspect_decoded_text(&mixed_utf8);
    if mixed_quality.replacement_ratio <= MAX_MIXED_REPLACEMENT_RATIO {
        if let Some(plan) = build_plan(UTF_8, "UTF-8", 0, mixed_quality, false, true) {
            return Some(plan);
        }
    }

    // 6. Legacy encoding detection via Mozilla chardetng + encoding_rs
    let mut detector = EncodingDetector::new();
    detector.feed(sample, !is_prefix);
    let (enc, confident) = detector.guess_assess(None, true);
    if confident && enc != UTF_8 {
        // Guard against single-byte encodings (e.g. windows-1252, which maps 0x80..=0x9F to
        // printable characters) misclassifying high-byte binary data as text.
        if enc.is_single_byte() {
            let raw_c1_count = sample.iter().filter(|&&b| (0x80..=0x9f).contains(&b)).count();
            let raw_c1_ratio = raw_c1_count as f64 / sample.len().max(1) as f64;
            if raw_c1_ratio > MAX_MIXED_CONTROL_RATIO {
                return None;
            }
        }
        let decoded = decode_sample_with_encoding(enc, sample, is_prefix);
        let quality = inspect_decoded_text(&decoded);
        let label = canonical_encoding_label(enc);
        if let Some(plan) = build_plan(enc, &label, 0, quality, true, true) {
            return Some(plan);
        }
    }

    None
}

pub fn handle_read_text(
    params: ReadTextParams,
    cancel: &AtomicBool,
) -> Result<ReadTextResult, SepError> {
    let resolved = resolve_execd_path(&params.path)?;
    let mut file = File::open(&resolved).map_err(io_err_to_sep)?;
    let meta = file.metadata().map_err(io_err_to_sep)?;
    if meta.is_dir() {
        return Err(SepError::new(
            "EISDIR",
            format!("path is a directory: {}", params.path),
        ));
    }
    let file_size = meta.len();
    let offset = params.offset.unwrap_or(1).max(1);
    let limit = params.limit.unwrap_or(DEFAULT_MAX_LINES).max(1);
    let max_bytes = params.max_bytes.unwrap_or(DEFAULT_MAX_BYTES).max(1);
    let max_line_chars = params.max_line_chars.unwrap_or(DEFAULT_MAX_LINE_CHARS);

    if file_size == 0 {
        return Ok(ReadTextResult {
            kind: "text".into(),
            file_size: 0,
            encoding: Some("UTF-8".into()),
            header_note: None,
            escaped_control_chars: None,
            lines: Vec::new(),
            offset,
            total_lines: Some(0),
            truncated_by_bytes: false,
            has_more_lines: false,
        });
    }

    // Read leading sample (up to 64 KiB) for encoding / binary detection.
    let sample_cap = (file_size as usize).min(TEXT_SAMPLE_MAX_BYTES);
    let mut sample = vec![0u8; sample_cap];
    let mut sample_read = 0usize;
    while sample_read < sample_cap {
        let n = file.read(&mut sample[sample_read..]).map_err(io_err_to_sep)?;
        if n == 0 {
            break;
        }
        sample_read += n;
    }
    sample.truncate(sample_read);
    let is_prefix = (sample_read as u64) < file_size;

    let plan = match detect_text_plan(&sample, is_prefix) {
        Some(p) => p,
        None => {
            return Ok(ReadTextResult {
                kind: "binary".into(),
                file_size,
                encoding: None,
                header_note: None,
                escaped_control_chars: None,
                lines: Vec::new(),
                offset,
                total_lines: None,
                truncated_by_bytes: false,
                has_more_lines: false,
            });
        }
    };

    // Rewind to start of content (skipping BOM if present) and stream line-by-line.
    file.seek(SeekFrom::Start(plan.bom_skip as u64))
        .map_err(io_err_to_sep)?;

    let mut decoder = plan.encoding.new_decoder_without_bom_handling();
    let mut raw_buf = vec![0u8; STREAM_CHUNK_BYTES];
    let mut utf8_buf = vec![0u8; STREAM_CHUNK_BYTES * 4];
    let mut pending = String::new();

    struct LineCollector {
        offset: usize,
        limit: usize,
        max_bytes: usize,
        max_line_chars: usize,
        escaped_any: bool,
        lines_out: Vec<String>,
        bytes_out: usize,
        line_count: usize,
        truncated_by_bytes: bool,
        has_more_lines: bool,
    }

    impl LineCollector {
        fn push(&mut self, raw_line: &str) -> bool {
            self.line_count += 1;
            if self.line_count < self.offset {
                return true;
            }
            if self.lines_out.len() >= self.limit {
                self.has_more_lines = true;
                return true;
            }
            let (cleaned, escaped) = escape_disallowed_controls_if_needed(raw_line);
            if escaped {
                self.escaped_any = true;
            }
            let truncated = truncate_line(&cleaned, self.max_line_chars);
            let add_bytes = truncated.len() + if self.lines_out.is_empty() { 0 } else { 1 };
            if self.bytes_out + add_bytes > self.max_bytes {
                // Guarantee forward progress on the first yielded line even under a tiny custom max_bytes.
                if self.lines_out.is_empty() {
                    let clipped = truncate_utf8_bytes(&truncated, self.max_bytes).to_string();
                    self.bytes_out += clipped.len();
                    self.lines_out.push(clipped);
                }
                self.truncated_by_bytes = true;
                self.has_more_lines = true;
                return false;
            }
            self.bytes_out += add_bytes;
            self.lines_out.push(truncated);
            true
        }
    }

    let mut collector = LineCollector {
        offset,
        limit,
        max_bytes,
        max_line_chars,
        escaped_any: plan.escaped_control_chars,
        lines_out: Vec::new(),
        bytes_out: 0,
        line_count: 0,
        truncated_by_bytes: false,
        has_more_lines: false,
    };
    let mut total_lines_exact = true;
    let mut scanned_after_limit: u64 = 0;

    let mut stop = false;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err(SepError::new("CANCELLED", "read_text cancelled"));
        }
        let n = file.read(&mut raw_buf).map_err(io_err_to_sep)?;
        let eof = n == 0;
        if collector.has_more_lines && !eof {
            scanned_after_limit += n as u64;
            if scanned_after_limit > LINE_COUNT_SCAN_CAP_BYTES {
                total_lines_exact = false;
                break;
            }
        }

        let mut in_off = 0usize;
        loop {
            let (res, read, written, _) =
                decoder.decode_to_utf8(&raw_buf[in_off..n], &mut utf8_buf, eof);
            in_off += read;
            if written > 0 {
                if let Ok(chunk) = std::str::from_utf8(&utf8_buf[..written]) {
                    pending.push_str(chunk);
                    // Extract complete lines (CRLF / LF / CR, deferring trailing CR until next chunk)
                    let bytes = pending.as_bytes();
                    let mut start = 0usize;
                    let mut i = 0usize;
                    while i < bytes.len() {
                        let b = bytes[i];
                        if b != b'\n' && b != b'\r' {
                            i += 1;
                            continue;
                        }
                        if b == b'\r' && i + 1 == bytes.len() {
                            break;
                        }
                        if !collector.push(&pending[start..i]) {
                            stop = true;
                            break;
                        }
                        if b == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                            i += 1;
                        }
                        i += 1;
                        start = i;
                    }
                    if stop {
                        break;
                    }
                    if start > 0 {
                        pending.drain(..start);
                    }
                }
            }
            if matches!(res, encoding_rs::CoderResult::InputEmpty) {
                break;
            }
        }

        if stop || eof {
            break;
        }
    }

    if !stop && total_lines_exact && !pending.is_empty() {
        let trimmed = pending.strip_suffix('\r').unwrap_or(&pending);
        let _ = collector.push(trimmed);
    }

    // Strip leading UTF-8 BOM only if it slipped through (already skipped via bom_skip,
    // but safeguard against any stray BOM on line 1).
    if offset == 1 {
        if let Some(first) = collector.lines_out.first_mut() {
            if let Some(rest) = first.strip_prefix('\u{feff}') {
                *first = rest.to_string();
            }
        }
    }

    let total_lines = if total_lines_exact && !stop {
        Some(collector.line_count)
    } else {
        None
    };

    let escaped_any = plan.escaped_control_chars || collector.escaped_any;
    let header_note = if !plan.escaped_control_chars && collector.escaped_any {
        match plan.header_note {
            None => Some(format!(
                "{}; mixed text (control characters escaped)",
                plan.label
            )),
            Some(existing) if existing.contains("mixed text (") && existing.ends_with(')') => {
                let prefix = &existing[..existing.len() - 1];
                Some(format!("{prefix}; control characters escaped)"))
            }
            Some(existing) => Some(format!(
                "{existing}; mixed text (control characters escaped)"
            )),
        }
    } else {
        plan.header_note
    };

    Ok(ReadTextResult {
        kind: "text".into(),
        file_size,
        encoding: Some(plan.label),
        header_note,
        escaped_control_chars: if escaped_any { Some(true) } else { None },
        lines: collector.lines_out,
        offset,
        total_lines,
        truncated_by_bytes: collector.truncated_by_bytes,
        has_more_lines: collector.has_more_lines,
    })
}

// ---------------------------------------------------------------------------
// fs.read_image
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct ReadImageParams {
    pub path: String,
    pub max_width: Option<u32>,
    /// Limit the long edge max(width, height) instead of width only (e.g. 2048px display copies).
    /// When present, takes precedence over `max_width` (unless `max_width` was explicitly given
    /// and is stricter). Never falls back to DEFAULT_MAX_IMAGE_WIDTH.
    #[serde(default)]
    pub max_edge: Option<u32>,
    pub max_bytes: Option<usize>,
    pub min_token_saving_ratio: Option<f64>,
    /// When the source image is PNG, try lossless RGBA PNG encoding first (keeps alpha) before
    /// falling back to the JPEG quality ladder if it exceeds `max_bytes`.
    #[serde(default)]
    pub preserve_png: Option<bool>,
    /// Pre-read raw byte cap (defaults to MAX_RAW_IMAGE_READ_BYTES = 64 MiB; capped at 64 MiB).
    #[serde(default)]
    pub max_original_bytes: Option<u64>,
}

#[derive(Debug, Serialize)]
pub struct ReadImageResult {
    pub mime_type: String,
    pub format: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    pub original_bytes: u64,
    pub bytes: usize,
    pub resized: bool,
    pub reencoded: bool,
    pub full_page_capped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decode_fallback: Option<bool>,
}

fn raw_image_tokens(width: u32, height: u32) -> f64 {
    ((width as f64 * height as f64) / 750.0).ceil()
}

fn effective_image_tokens(width: u32, height: u32) -> f64 {
    let w = width as f64;
    let h = height as f64;
    let long_edge = w.max(h);
    let scale = (PROVIDER_MAX_LONG_EDGE / long_edge)
        .min((PROVIDER_MAX_PIXELS / (w * h)).sqrt())
        .min(1.0);
    if scale >= 1.0 {
        raw_image_tokens(width, height)
    } else {
        let sw = (w * scale).round().max(1.0) as u32;
        let sh = (h * scale).round().max(1.0) as u32;
        raw_image_tokens(sw, sh)
    }
}

fn plan_downscale(
    width: u32,
    height: u32,
    max_width: u32,
    min_token_saving_ratio: f64,
) -> Option<(u32, u32)> {
    if width == 0 || height == 0 || max_width == 0 {
        return None;
    }
    let target_w = width.min(max_width);
    if target_w >= width {
        return None;
    }
    let target_h = ((height as f64 * target_w as f64) / width as f64)
        .round()
        .max(1.0) as u32;
    let before = effective_image_tokens(width, height);
    let after = effective_image_tokens(target_w, target_h);
    if after > before * (1.0 - min_token_saving_ratio) {
        return None;
    }
    Some((target_w, target_h))
}

fn plan_downscale_edge(
    width: u32,
    height: u32,
    max_edge: u32,
    min_token_saving_ratio: f64,
) -> Option<(u32, u32)> {
    if width == 0 || height == 0 || max_edge == 0 {
        return None;
    }
    let long_edge = width.max(height);
    if long_edge <= max_edge {
        return None;
    }
    let scale = max_edge as f64 / long_edge as f64;
    let target_w = (width as f64 * scale).round().max(1.0) as u32;
    let target_h = (height as f64 * scale).round().max(1.0) as u32;
    if min_token_saving_ratio > 0.0 {
        let before = effective_image_tokens(width, height);
        let after = effective_image_tokens(target_w, target_h);
        if after > before * (1.0 - min_token_saving_ratio) {
            return None;
        }
    }
    Some((target_w, target_h))
}

fn mime_and_format_for_ext(path: &Path) -> Option<(&'static str, &'static str)> {
    let ext = path.extension()?.to_str()?.to_ascii_lowercase();
    match ext.as_str() {
        "png" => Some(("image/png", "PNG")),
        "jpg" | "jpeg" => Some(("image/jpeg", "JPEG")),
        "gif" => Some(("image/gif", "GIF")),
        "webp" => Some(("image/webp", "WEBP")),
        "bmp" => Some(("image/bmp", "BMP")),
        _ => None,
    }
}

fn mime_and_format_for_image_format(fmt: ImageFormat) -> Option<(&'static str, &'static str)> {
    match fmt {
        ImageFormat::Png => Some(("image/png", "PNG")),
        ImageFormat::Jpeg => Some(("image/jpeg", "JPEG")),
        ImageFormat::Gif => Some(("image/gif", "GIF")),
        ImageFormat::WebP => Some(("image/webp", "WEBP")),
        ImageFormat::Bmp => Some(("image/bmp", "BMP")),
        _ => None,
    }
}

fn format_size_short(bytes: u64) -> String {
    if bytes < 1024 {
        format!("{bytes}B")
    } else if bytes < 1024 * 1024 {
        format!("{:.1}KB", bytes as f64 / 1024.0)
    } else {
        format!("{:.1}MB", bytes as f64 / (1024.0 * 1024.0))
    }
}

pub fn handle_read_image(
    params: ReadImageParams,
    max_frame_bytes: usize,
    cancel: &AtomicBool,
) -> Result<(ReadImageResult, Vec<u8>), SepError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "read_image cancelled"));
    }
    let resolved = resolve_execd_path(&params.path)?;
    let mut file = File::open(&resolved).map_err(io_err_to_sep)?;
    let meta = file.metadata().map_err(io_err_to_sep)?;
    if meta.is_dir() {
        return Err(SepError::new(
            "EISDIR",
            format!("path is a directory: {}", params.path),
        ));
    }
    let original_bytes = meta.len();
    let raw_cap = params
        .max_original_bytes
        .unwrap_or(MAX_RAW_IMAGE_READ_BYTES)
        .min(MAX_RAW_IMAGE_READ_BYTES);
    if original_bytes > raw_cap {
        return Err(SepError::new(
            "EFBIG",
            format!(
                "Image too large ({}): {}",
                format_size_short(original_bytes),
                params.path
            ),
        ));
    }

    let mut raw = Vec::with_capacity(original_bytes as usize);
    file.read_to_end(&mut raw).map_err(io_err_to_sep)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "read_image cancelled"));
    }

    let max_width = params.max_width.unwrap_or(DEFAULT_MAX_IMAGE_WIDTH);
    let max_bytes = params
        .max_bytes
        .unwrap_or(DEFAULT_MAX_IMAGE_BYTES)
        .min(max_frame_bytes.saturating_sub(4096).max(1));
    let min_saving = params
        .min_token_saving_ratio
        .unwrap_or(DEFAULT_MIN_TOKEN_SAVING_RATIO);

    // Fast header sniff (no full pixel decode).
    let guessed = ImageReader::new(Cursor::new(&raw)).with_guessed_format().ok();
    let guessed_fmt = guessed.as_ref().and_then(|r| r.format());
    let header_dims = guessed.and_then(|r| r.into_dimensions().ok());

    let (mime_type, format) = mime_and_format_for_ext(&resolved)
        .or_else(|| guessed_fmt.and_then(mime_and_format_for_image_format))
        .unwrap_or(("image/png", "PNG"));

    let plan_for = |w: u32, h: u32| match params.max_edge {
        Some(edge) => {
            let by_edge = plan_downscale_edge(w, h, edge, min_saving);
            match (params.max_width, by_edge) {
                (Some(mw), Some((pw, ph))) if mw < pw => {
                    let target_h = ((ph as f64 * mw as f64) / pw as f64).round().max(1.0) as u32;
                    Some((mw, target_h))
                }
                (Some(mw), None) => plan_downscale(w, h, mw, min_saving),
                _ => by_edge,
            }
        }
        None => plan_downscale(w, h, max_width, min_saving),
    };
    let is_source_png = guessed_fmt == Some(ImageFormat::Png);
    let preserve_png = params.preserve_png.unwrap_or(false) && is_source_png;

    let plan = header_dims.and_then(|(w, h)| plan_for(w, h));
    if plan.is_none() && raw.len() <= max_bytes {
        let full_page_capped = header_dims
            .map(|(w, h)| match params.max_edge {
                Some(edge) => w.max(h) > edge,
                None => w > max_width,
            })
            .unwrap_or(false);
        let bytes_len = raw.len();
        return Ok((
            ReadImageResult {
                mime_type: mime_type.into(),
                format: format.into(),
                original_width: header_dims.map(|(w, _)| w),
                original_height: header_dims.map(|(_, h)| h),
                width: header_dims.map(|(w, _)| w),
                height: header_dims.map(|(_, h)| h),
                original_bytes,
                bytes: bytes_len,
                resized: false,
                reencoded: false,
                full_page_capped,
                decode_fallback: None,
            },
            raw,
        ));
    }

    // Needs downscale or byte reduction: decode in execution plane.
    let img = match image::load_from_memory(&raw) {
        Ok(i) => i,
        Err(_) => {
            if raw.len() <= max_bytes {
                let bytes_len = raw.len();
                return Ok((
                    ReadImageResult {
                        mime_type: mime_type.into(),
                        format: format.into(),
                        original_width: header_dims.map(|(w, _)| w),
                        original_height: header_dims.map(|(_, h)| h),
                        width: header_dims.map(|(w, _)| w),
                        height: header_dims.map(|(_, h)| h),
                        original_bytes,
                        bytes: bytes_len,
                        resized: false,
                        reencoded: false,
                        full_page_capped: false,
                        decode_fallback: Some(true),
                    },
                    raw,
                ));
            }
            return Err(SepError::new(
                "EIO",
                format!(
                    "Image too large ({}) and cannot be decoded for compression: {}",
                    format_size_short(original_bytes),
                    params.path
                ),
            ));
        }
    };

    let orig_w = img.width();
    let orig_h = img.height();
    let (base_w, base_h) = plan
        .or_else(|| plan_for(orig_w, orig_h))
        .unwrap_or((orig_w, orig_h));

    for &factor in EXTRA_DOWNSCALE_STEPS {
        if cancel.load(Ordering::Relaxed) {
            return Err(SepError::new("CANCELLED", "read_image cancelled"));
        }
        let target_w = ((base_w as f64) * factor).round().max(1.0) as u32;
        let target_h = ((base_h as f64) * factor).round().max(1.0) as u32;
        let working = if target_w != orig_w || target_h != orig_h {
            img.resize_exact(target_w, target_h, FilterType::Triangle)
        } else {
            img.clone()
        };
        let new_w = working.width();
        let new_h = working.height();

        if preserve_png {
            let rgba = working.to_rgba8();
            let mut png_buf = Vec::new();
            let encoder = PngEncoder::new(&mut png_buf);
            if encoder
                .write_image(rgba.as_raw(), new_w, new_h, ColorType::Rgba8.into())
                .is_ok()
                && png_buf.len() <= max_bytes
            {
                let bytes_len = png_buf.len();
                return Ok((
                    ReadImageResult {
                        mime_type: "image/png".into(),
                        format: "PNG".into(),
                        original_width: Some(orig_w),
                        original_height: Some(orig_h),
                        width: Some(new_w),
                        height: Some(new_h),
                        original_bytes,
                        bytes: bytes_len,
                        resized: new_w != orig_w || new_h != orig_h,
                        reencoded: true,
                        full_page_capped: false,
                        decode_fallback: None,
                    },
                    png_buf,
                ));
            }
        }

        let rgb = working.to_rgb8();

        for &quality in JPEG_QUALITY_STEPS {
            if cancel.load(Ordering::Relaxed) {
                return Err(SepError::new("CANCELLED", "read_image cancelled"));
            }
            let mut jpeg_buf = Vec::new();
            let mut encoder = JpegEncoder::new_with_quality(&mut jpeg_buf, quality);
            encoder
                .encode(rgb.as_raw(), new_w, new_h, ColorType::Rgb8.into())
                .map_err(|e| SepError::new("EIO", format!("JPEG encode failed: {e}")))?;
            if jpeg_buf.len() <= max_bytes {
                let bytes_len = jpeg_buf.len();
                return Ok((
                    ReadImageResult {
                        mime_type: "image/jpeg".into(),
                        format: "JPEG".into(),
                        original_width: Some(orig_w),
                        original_height: Some(orig_h),
                        width: Some(new_w),
                        height: Some(new_h),
                        original_bytes,
                        bytes: bytes_len,
                        resized: new_w != orig_w || new_h != orig_h,
                        reencoded: true,
                        full_page_capped: false,
                        decode_fallback: None,
                    },
                    jpeg_buf,
                ));
            }
        }
    }

    Err(SepError::new(
        "EFBIG",
        format!(
            "Image too large to compress under {}: {} ({}, {}x{}). Re-capture with a narrower viewport or target a single element (browser devtools_action=\"snapshot\" + uid).",
            format_size_short(max_bytes as u64),
            params.path,
            format_size_short(original_bytes),
            orig_w,
            orig_h
        ),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgb};
    use std::fs;

    fn temp_dir(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "shuvix-read-ops-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn read_text_paginates_utf8_and_caps_bytes() {
        let dir = temp_dir("utf8");
        let p = dir.join("sample.txt");
        fs::write(&p, "line1\nline2\nline3\nline4\nline5").unwrap();
        let cancel = AtomicBool::new(false);
        let res = handle_read_text(
            ReadTextParams {
                path: p.to_string_lossy().into_owned(),
                offset: Some(2),
                limit: Some(2),
                max_bytes: None,
                max_line_chars: None,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(res.kind, "text");
        assert_eq!(res.encoding.as_deref(), Some("UTF-8"));
        assert_eq!(res.lines, vec!["line2", "line3"]);
        assert_eq!(res.total_lines, Some(5));
        assert!(res.has_more_lines);
        assert!(!res.truncated_by_bytes);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_text_detects_gb18030_and_rejects_binary() {
        let dir = temp_dir("gbk-bin");
        let gbk_path = dir.join("gbk.txt");
        let (encoded, _, _) = encoding_rs::GB18030.encode("你好世界，这是中文测试内容\n第二行中文内容");
        fs::write(&gbk_path, &*encoded).unwrap();
        let cancel = AtomicBool::new(false);
        let res = handle_read_text(
            ReadTextParams {
                path: gbk_path.to_string_lossy().into_owned(),
                offset: None,
                limit: None,
                max_bytes: None,
                max_line_chars: None,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(res.kind, "text");
        assert_eq!(res.lines[0], "你好世界，这是中文测试内容");
        assert_eq!(res.lines[1], "第二行中文内容");

        let bin_path = dir.join("raw.bin");
        let mut bin = vec![0u8; 256];
        for (i, b) in bin.iter_mut().enumerate() {
            *b = (i % 16) as u8;
        }
        fs::write(&bin_path, &bin).unwrap();
        let bin_res = handle_read_text(
            ReadTextParams {
                path: bin_path.to_string_lossy().into_owned(),
                offset: None,
                limit: None,
                max_bytes: None,
                max_line_chars: None,
            },
            &cancel,
        )
        .unwrap();
        assert_eq!(bin_res.kind, "binary");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_image_direct_and_downscale() {
        let dir = temp_dir("img");
        // Small PNG: direct pass-through without reencoding
        let small = dir.join("small.png");
        let small_img: ImageBuffer<Rgb<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(200, 100, Rgb([10, 120, 220]));
        small_img.save(&small).unwrap();
        let cancel = AtomicBool::new(false);
        let (meta_small, bytes_small) = handle_read_image(
            ReadImageParams {
                path: small.to_string_lossy().into_owned(),
                max_width: None,
                max_bytes: None,
                min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
            },
            16 * 1024 * 1024,
            &cancel,
        )
        .unwrap();
        assert_eq!(meta_small.mime_type, "image/png");
        assert!(!meta_small.resized);
        assert!(!meta_small.reencoded);
        assert_eq!(meta_small.width, Some(200));
        assert_eq!(bytes_small, fs::read(&small).unwrap());

        // Wide PNG (1440x900): downscales to 1024px wide and reencodes to JPEG
        let wide = dir.join("wide.png");
        let wide_img: ImageBuffer<Rgb<u8>, Vec<u8>> =
            ImageBuffer::from_pixel(1440, 900, Rgb([40, 80, 160]));
        wide_img.save(&wide).unwrap();
        let (meta_wide, bytes_wide) = handle_read_image(
            ReadImageParams {
                path: wide.to_string_lossy().into_owned(),
                max_width: None,
                max_bytes: None,
                min_token_saving_ratio: None,
            max_edge: None,
            preserve_png: None,
            max_original_bytes: None,
            },
            16 * 1024 * 1024,
            &cancel,
        )
        .unwrap();
        assert_eq!(meta_wide.mime_type, "image/jpeg");
        assert!(meta_wide.resized);
        assert!(meta_wide.reencoded);
        assert_eq!(meta_wide.width, Some(1024));
        assert_eq!(meta_wide.height, Some(640));
        assert_eq!(meta_wide.original_width, Some(1440));
        assert!(bytes_wide.len() <= DEFAULT_MAX_IMAGE_BYTES);
        let _ = fs::remove_dir_all(&dir);
    }
}
