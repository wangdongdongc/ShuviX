//! Execution-plane `edit` primitive (`fs.edit_text`).
//!
//! Keeps read-match-diff-write next to the data so remote / Docker / Unkernel sessions never ship
//! multi-megabyte files back to the control plane just to replace a few lines or compute a preview diff.
//!
//! Two-phase workflow for control-plane approval:
//! 1. `dry_run: true` — reads file locally, runs the 6-level replacer chain, computes a capped unified
//!    diff and original file SHA-256 fingerprint, without modifying disk.
//! 2. `dry_run: false` + `expected_sha256` — verifies the file has not changed externally (returns
//!    `ECONFLICT` if modified), applies the edit in-place preserving BOM and line endings (CRLF/LF),
//!    and returns updated metadata (`mtime_ms`, `file_size`, `content_sha256`, `is_shuvix_md`).

use crate::fs_ops::resolve_execd_path;
use crate::protocol::SepError;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::ops::Range;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::UNIX_EPOCH;

const MAX_EDIT_FILE_BYTES: u64 = 128 * 1024 * 1024;
const DEFAULT_CONTEXT_LINES: usize = 4;
const DIFF_MAX_LINES: usize = 1200;
const DIFF_MAX_CHARS: usize = 256 * 1024;
const MAX_LCS_CELLS: usize = 2_000_000;

fn metadata_mtime_ms(meta: &fs::Metadata) -> f64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs_f64() * 1000.0)
        .unwrap_or(0.0)
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

// ---------------------------------------------------------------------------
// Public SEP request / response types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
pub struct EditTextParams {
    pub path: String,
    pub old_text: String,
    pub new_text: String,
    #[serde(default)]
    pub dry_run: bool,
    #[serde(default)]
    pub expected_sha256: Option<String>,
    #[serde(default)]
    pub context_lines: Option<usize>,
}

#[derive(Debug, Serialize)]
pub struct EditTextResult {
    pub diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub first_changed_line: Option<usize>,
    pub replacer_name: String,
    pub applied: bool,
    pub content_sha256: String,
    pub file_size: u64,
    pub mtime_ms: f64,
    /// True when the resulting file starts with YAML frontmatter containing a `shuvix:` marker.
    /// Allows control plane to skip post-edit contract-md reread for ordinary `.md` files.
    pub is_shuvix_md: bool,
}

// ---------------------------------------------------------------------------
// BOM / line-ending normalization (matching packages/agent-runtime/src/fileTools/editDiff.ts)
// ---------------------------------------------------------------------------

fn strip_bom(content: &str) -> (&'static str, &str) {
    if let Some(rest) = content.strip_prefix('\u{feff}') {
        ("\u{feff}", rest)
    } else {
        ("", content)
    }
}

fn detect_line_ending(content: &str) -> &'static str {
    let crlf_idx = content.find("\r\n");
    let lf_idx = content.find('\n');
    match (crlf_idx, lf_idx) {
        (Some(c), Some(l)) if c < l => "\r\n",
        _ => "\n",
    }
}

fn normalize_to_lf(text: &str) -> String {
    if !text.contains('\r') {
        return text.to_string();
    }
    let mut out = String::with_capacity(text.len());
    let bytes = text.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' {
            if i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
                i += 1;
            }
            out.push('\n');
            i += 1;
        } else {
            let start = i;
            i += 1;
            while i < bytes.len() && bytes[i] != b'\r' {
                i += 1;
            }
            out.push_str(&text[start..i]);
        }
    }
    out
}

fn restore_line_endings(text: &str, ending: &str) -> String {
    if ending == "\r\n" {
        text.replace('\n', "\r\n")
    } else {
        text.to_string()
    }
}

fn is_shuvix_marker_line(trimmed: &str) -> bool {
    let lower = trimmed.to_ascii_lowercase();
    if let Some(rest) = lower.strip_prefix("shuvix") {
        let after_ws = rest.trim_start_matches([' ', '\t']);
        return after_ws.starts_with(':') || rest.starts_with('-');
    }
    false
}

fn detect_shuvix_frontmatter(text: &str) -> bool {
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = body.split('\n');
    let mut found_open = false;
    for line in lines.by_ref() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed == "---" {
            found_open = true;
        }
        break;
    }
    if !found_open {
        return false;
    }
    let mut scanned_bytes = 0usize;
    let mut has_marker = false;
    for (idx, line) in lines.enumerate() {
        if idx >= 500 || scanned_bytes > 64 * 1024 {
            // Unusually huge frontmatter: conservatively let control plane inspect it.
            return true;
        }
        scanned_bytes += line.len() + 1;
        let trimmed = line.trim();
        if trimmed == "---" {
            return has_marker;
        }
        if is_shuvix_marker_line(trimmed) {
            has_marker = true;
        }
    }
    false
}

// ---------------------------------------------------------------------------
// 6-level replacer chain (matching packages/agent-runtime/src/fileTools/replacers.ts)
// ---------------------------------------------------------------------------

fn levenshtein_chars(a: &str, b: &str) -> usize {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    let m = ac.len();
    let n = bc.len();
    if m == 0 {
        return n;
    }
    if n == 0 {
        return m;
    }
    let mut prev: Vec<usize> = (0..=n).collect();
    let mut curr = vec![0usize; n + 1];
    for i in 1..=m {
        curr[0] = i;
        for j in 1..=n {
            let cost = if ac[i - 1] == bc[j - 1] { 0 } else { 1 };
            curr[j] = (prev[j] + 1)
                .min(curr[j - 1] + 1)
                .min(prev[j - 1] + cost);
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    prev[n]
}

fn find_exact(content: &str, old_text: &str) -> Vec<Range<usize>> {
    if old_text.is_empty() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let mut pos = 0usize;
    while pos <= content.len() {
        match content[pos..].find(old_text) {
            Some(rel) => {
                let idx = pos + rel;
                matches.push(idx..(idx + old_text.len()));
                let step = content[idx..].chars().next().map_or(1, char::len_utf8);
                pos = idx + step;
            }
            None => break,
        }
    }
    matches
}

fn normalize_unicode_char(ch: char) -> char {
    match ch {
        '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => '\'',
        '\u{201C}' | '\u{201D}' | '\u{201E}' | '\u{201F}' => '"',
        '\u{2010}' | '\u{2011}' | '\u{2012}' | '\u{2013}' | '\u{2014}' | '\u{2015}'
        | '\u{2212}' => '-',
        '\u{00A0}' | '\u{2002}'..='\u{200A}' | '\u{202F}' | '\u{205F}' | '\u{3000}' => ' ',
        other => other,
    }
}

fn find_unicode_normalized(content: &str, old_text: &str) -> Vec<Range<usize>> {
    if old_text.is_empty() {
        return Vec::new();
    }
    let mut char_starts: Vec<usize> = Vec::new();
    let mut norm_content: Vec<char> = Vec::new();
    let mut content_changed = false;
    for (byte_idx, ch) in content.char_indices() {
        char_starts.push(byte_idx);
        let n = normalize_unicode_char(ch);
        if n != ch {
            content_changed = true;
        }
        norm_content.push(n);
    }
    char_starts.push(content.len());

    let mut norm_old: Vec<char> = Vec::new();
    let mut old_changed = false;
    for ch in old_text.chars() {
        let n = normalize_unicode_char(ch);
        if n != ch {
            old_changed = true;
        }
        norm_old.push(n);
    }

    if !content_changed && !old_changed {
        return Vec::new();
    }
    if norm_old.is_empty() || norm_old.len() > norm_content.len() {
        return Vec::new();
    }

    let mut matches = Vec::new();
    let end = norm_content.len() - norm_old.len();
    for i in 0..=end {
        if norm_content[i..i + norm_old.len()] == norm_old[..] {
            matches.push(char_starts[i]..char_starts[i + norm_old.len()]);
        }
    }
    matches
}

struct LineSpan<'a> {
    start: usize,
    text: &'a str,
}

fn split_line_spans(content: &str) -> Vec<LineSpan<'_>> {
    let mut spans = Vec::new();
    let mut start = 0usize;
    for part in content.split('\n') {
        spans.push(LineSpan { start, text: part });
        start += part.len() + 1;
    }
    spans
}

fn block_byte_range(spans: &[LineSpan<'_>], line_start: usize, line_count: usize) -> Range<usize> {
    let start = spans[line_start].start;
    let last = &spans[line_start + line_count - 1];
    let end = last.start + last.text.len();
    start..end
}

fn find_line_trimmed(content: &str, old_text: &str) -> Vec<Range<usize>> {
    let search_lines: Vec<&str> = old_text.split('\n').map(str::trim_end).collect();
    if search_lines.iter().all(|l| l.is_empty()) {
        return Vec::new();
    }
    let content_spans = split_line_spans(content);
    if search_lines.len() > content_spans.len() {
        return Vec::new();
    }
    let mut matches = Vec::new();
    let max_i = content_spans.len() - search_lines.len();
    for i in 0..=max_i {
        let mut all_match = true;
        for j in 0..search_lines.len() {
            if content_spans[i + j].text.trim_end() != search_lines[j] {
                all_match = false;
                break;
            }
        }
        if all_match {
            matches.push(block_byte_range(&content_spans, i, search_lines.len()));
        }
    }
    matches
}

fn find_whitespace_normalized(content: &str, old_text: &str) -> Vec<Range<usize>> {
    let tokens: Vec<&str> = old_text.split_whitespace().collect();
    if tokens.is_empty() {
        return Vec::new();
    }
    // Fast pre-check on collapsed whitespace
    let norm_old = tokens.join(" ");
    let norm_content = content.split_whitespace().collect::<Vec<_>>().join(" ");
    if !norm_content.contains(&norm_old) {
        return Vec::new();
    }

    let mut matches = Vec::new();
    let content_len = content.len();
    let mut search_start = 0usize;

    while search_start < content_len {
        let mut non_ws_start = None;
        for (rel, ch) in content[search_start..].char_indices() {
            if !ch.is_whitespace() {
                non_ws_start = Some(search_start + rel);
                break;
            }
        }
        let Some(start) = non_ws_start else {
            break;
        };

        let mut pos = start;
        let mut token_idx = 0usize;
        let mut match_end = start;

        while token_idx < tokens.len() && pos < content_len {
            // Skip whitespace
            while pos < content_len {
                let ch = content[pos..].chars().next().unwrap();
                if ch.is_whitespace() {
                    pos += ch.len_utf8();
                } else {
                    break;
                }
            }
            if pos >= content_len {
                break;
            }
            let token = tokens[token_idx];
            if content[pos..].starts_with(token) {
                match_end = pos + token.len();
                pos = match_end;
                token_idx += 1;
            } else {
                break;
            }
        }

        if token_idx == tokens.len() {
            matches.push(start..match_end);
            search_start = match_end;
        } else {
            let step = content[start..].chars().next().map_or(1, char::len_utf8);
            search_start = start + step;
        }
    }
    matches
}

fn indent_size(line: &str) -> usize {
    line.chars().take_while(|c| c.is_whitespace()).count()
}

fn gcd(mut a: usize, mut b: usize) -> usize {
    while b != 0 {
        let t = b;
        b = a % b;
        a = t;
    }
    a
}

fn normalized_indent_pattern(lines: &[&str]) -> Vec<isize> {
    let sizes: Vec<isize> = lines
        .iter()
        .map(|l| {
            if l.trim().is_empty() {
                -1
            } else {
                indent_size(l) as isize
            }
        })
        .collect();
    let min_non_neg = sizes.iter().copied().filter(|&s| s >= 0).min();
    let Some(base) = min_non_neg else {
        return sizes;
    };
    let relative: Vec<isize> = sizes
        .iter()
        .map(|&s| if s == -1 { -1 } else { s - base })
        .collect();
    let unit = relative
        .iter()
        .copied()
        .filter(|&s| s > 0)
        .map(|s| s as usize)
        .reduce(gcd);
    match unit {
        None | Some(0) => relative,
        Some(u) => relative
            .iter()
            .map(|&s| if s == -1 { -1 } else { s / u as isize })
            .collect(),
    }
}

fn find_indentation_flexible(content: &str, old_text: &str) -> Vec<Range<usize>> {
    let search_lines: Vec<&str> = old_text.split('\n').collect();
    if search_lines.len() < 2 {
        return Vec::new();
    }
    let search_trimmed: Vec<&str> = search_lines.iter().map(|l| l.trim()).collect();
    if search_trimmed.iter().all(|l| l.is_empty()) {
        return Vec::new();
    }
    let search_pattern = normalized_indent_pattern(&search_lines);
    let content_spans = split_line_spans(content);
    if search_lines.len() > content_spans.len() {
        return Vec::new();
    }

    let mut matches = Vec::new();
    let max_i = content_spans.len() - search_lines.len();
    for i in 0..=max_i {
        let mut content_match = true;
        for j in 0..search_lines.len() {
            if content_spans[i + j].text.trim() != search_trimmed[j] {
                content_match = false;
                break;
            }
        }
        if !content_match {
            continue;
        }

        let block_texts: Vec<&str> = content_spans[i..i + search_lines.len()]
            .iter()
            .map(|s| s.text)
            .collect();
        let block_pattern = normalized_indent_pattern(&block_texts);
        if block_pattern != search_pattern {
            continue;
        }

        let range = block_byte_range(&content_spans, i, search_lines.len());
        if &content[range.clone()] == old_text {
            continue;
        }
        matches.push(range);
    }
    matches
}

fn find_block_anchor(content: &str, old_text: &str) -> Vec<Range<usize>> {
    let search_lines: Vec<&str> = old_text.split('\n').collect();
    if search_lines.len() < 3 {
        return Vec::new();
    }
    let first_line = search_lines[0].trim_end();
    let last_line = search_lines[search_lines.len() - 1].trim_end();
    if first_line.is_empty() || last_line.is_empty() {
        return Vec::new();
    }
    let content_spans = split_line_spans(content);
    if search_lines.len() > content_spans.len() {
        return Vec::new();
    }

    let mut candidates: Vec<(usize, f64)> = Vec::new();
    let max_i = content_spans.len() - search_lines.len();
    for i in 0..=max_i {
        if content_spans[i].text.trim_end() != first_line {
            continue;
        }
        let end_line_idx = i + search_lines.len() - 1;
        if content_spans[end_line_idx].text.trim_end() != last_line {
            continue;
        }

        let mid_search = &search_lines[1..search_lines.len() - 1];
        let mid_content = &content_spans[i + 1..end_line_idx];
        let lines_to_check = mid_search.len().min(mid_content.len());
        let similarity = if lines_to_check == 0 {
            1.0
        } else {
            let mut sum = 0.0f64;
            for j in 0..lines_to_check {
                let a = mid_search[j].trim();
                let b = mid_content[j].text.trim();
                let max_len = a.chars().count().max(b.chars().count());
                if max_len == 0 {
                    sum += 1.0 / lines_to_check as f64;
                } else {
                    sum += (1.0 - levenshtein_chars(a, b) as f64 / max_len as f64)
                        / lines_to_check as f64;
                }
            }
            sum
        };
        candidates.push((i, similarity));
    }

    if candidates.is_empty() {
        return Vec::new();
    }
    let best_line_start = if candidates.len() == 1 {
        candidates[0].0
    } else {
        candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
        if candidates[0].1 < 0.3 {
            return Vec::new();
        }
        candidates[0].0
    };

    vec![block_byte_range(
        &content_spans,
        best_line_start,
        search_lines.len(),
    )]
}

struct ReplaceOutcome {
    content: String,
    replacer_name: &'static str,
}

fn replace_with_fallback(
    content: &str,
    old_text: &str,
    new_text: &str,
) -> Result<ReplaceOutcome, SepError> {
    if old_text.is_empty() {
        return Err(SepError::new(
            "EINVAL",
            "oldText is empty. Quote the exact text to replace, copied from the file.",
        ));
    }

    type MatcherFn = fn(&str, &str) -> Vec<Range<usize>>;
    let chain: &[(&'static str, MatcherFn)] = &[
        ("Exact", find_exact),
        ("UnicodeNormalized", find_unicode_normalized),
        ("LineTrimmed", find_line_trimmed),
        ("WhitespaceNormalized", find_whitespace_normalized),
        ("IndentationFlexible", find_indentation_flexible),
        ("BlockAnchor", find_block_anchor),
    ];

    let mut last_multiple_count = 0usize;
    for &(name, matcher) in chain {
        let matches = matcher(content, old_text);
        if matches.len() == 1 {
            let range = &matches[0];
            let mut out =
                String::with_capacity(content.len() - (range.end - range.start) + new_text.len());
            out.push_str(&content[..range.start]);
            out.push_str(new_text);
            out.push_str(&content[range.end..]);
            return Ok(ReplaceOutcome {
                content: out,
                replacer_name: name,
            });
        }
        if matches.len() > 1 {
            last_multiple_count = matches.len();
        }
    }

    if last_multiple_count > 0 {
        return Err(SepError::new(
            "EEDIT_MULTIPLE",
            format!(
                "Found {last_multiple_count} matches. The text must be unique; provide more surrounding context."
            ),
        ));
    }
    Err(SepError::new(
        "EEDIT_NOT_FOUND",
        "No match found. The oldText must match the file content (including whitespace and newlines).",
    ))
}

// ---------------------------------------------------------------------------
// Unified diff + cap (matching packages/agent-runtime/src/fileTools/editDiff.ts)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum DiffKind {
    Equal,
    Added,
    Removed,
}

struct DiffPart<'a> {
    kind: DiffKind,
    lines: Vec<&'a str>,
}

/// Split into line tokens preserving trailing `\n` (matching jsdiff `Diff.diffLines`) so
/// adding or removing a trailing newline at EOF is detected as a real diff change.
fn split_diff_lines(text: &str) -> Vec<&str> {
    if text.is_empty() {
        return Vec::new();
    }
    text.split_inclusive('\n').collect()
}

fn strip_line_newline(token: &str) -> &str {
    token.strip_suffix('\n').unwrap_or(token)
}

fn push_part<'a>(out: &mut Vec<DiffPart<'a>>, kind: DiffKind, line: &'a str) {
    if let Some(last) = out.last_mut() {
        if last.kind == kind {
            last.lines.push(line);
            return;
        }
    }
    out.push(DiffPart {
        kind,
        lines: vec![line],
    });
}

fn diff_line_slices<'a>(old_lines: &[&'a str], new_lines: &[&'a str]) -> Vec<DiffPart<'a>> {
    // 1. O(N) trim common prefix & suffix so single-hunk edits on giant files are instant.
    let mut prefix = 0usize;
    let min_len = old_lines.len().min(new_lines.len());
    while prefix < min_len && old_lines[prefix] == new_lines[prefix] {
        prefix += 1;
    }

    let mut suffix = 0usize;
    while suffix < (old_lines.len() - prefix)
        && suffix < (new_lines.len() - prefix)
        && old_lines[old_lines.len() - 1 - suffix] == new_lines[new_lines.len() - 1 - suffix]
    {
        suffix += 1;
    }

    let mut parts: Vec<DiffPart<'a>> = Vec::new();
    if prefix > 0 {
        parts.push(DiffPart {
            kind: DiffKind::Equal,
            lines: old_lines[..prefix].to_vec(),
        });
    }

    let old_mid = &old_lines[prefix..old_lines.len() - suffix];
    let new_mid = &new_lines[prefix..new_lines.len() - suffix];

    if !old_mid.is_empty() || !new_mid.is_empty() {
        if old_mid.is_empty() {
            parts.push(DiffPart {
                kind: DiffKind::Added,
                lines: new_mid.to_vec(),
            });
        } else if new_mid.is_empty() {
            parts.push(DiffPart {
                kind: DiffKind::Removed,
                lines: old_mid.to_vec(),
            });
        } else if old_mid.len().saturating_mul(new_mid.len()) <= MAX_LCS_CELLS {
            // Exact LCS diff inside the changed hunk (Removed emitted before Added, matching jsdiff).
            let m = old_mid.len();
            let n = new_mid.len();
            let stride = n + 1;
            let mut dp = vec![0u32; (m + 1) * stride];
            for i in (0..m).rev() {
                for j in (0..n).rev() {
                    dp[i * stride + j] = if old_mid[i] == new_mid[j] {
                        dp[(i + 1) * stride + (j + 1)] + 1
                    } else {
                        dp[(i + 1) * stride + j].max(dp[i * stride + (j + 1)])
                    };
                }
            }
            let mut i = 0usize;
            let mut j = 0usize;
            while i < m && j < n {
                if old_mid[i] == new_mid[j] {
                    push_part(&mut parts, DiffKind::Equal, old_mid[i]);
                    i += 1;
                    j += 1;
                } else if dp[(i + 1) * stride + j] >= dp[i * stride + (j + 1)] {
                    push_part(&mut parts, DiffKind::Removed, old_mid[i]);
                    i += 1;
                } else {
                    push_part(&mut parts, DiffKind::Added, new_mid[j]);
                    j += 1;
                }
            }
            while i < m {
                push_part(&mut parts, DiffKind::Removed, old_mid[i]);
                i += 1;
            }
            while j < n {
                push_part(&mut parts, DiffKind::Added, new_mid[j]);
                j += 1;
            }
        } else {
            // Very large changed hunk: emit Removed + Added directly (capped to 1200 lines downstream).
            parts.push(DiffPart {
                kind: DiffKind::Removed,
                lines: old_mid.to_vec(),
            });
            parts.push(DiffPart {
                kind: DiffKind::Added,
                lines: new_mid.to_vec(),
            });
        }
    }

    if suffix > 0 {
        let suffix_slice = &old_lines[old_lines.len() - suffix..];
        if let Some(last) = parts.last_mut() {
            if last.kind == DiffKind::Equal {
                last.lines.extend_from_slice(suffix_slice);
            } else {
                parts.push(DiffPart {
                    kind: DiffKind::Equal,
                    lines: suffix_slice.to_vec(),
                });
            }
        } else {
            parts.push(DiffPart {
                kind: DiffKind::Equal,
                lines: suffix_slice.to_vec(),
            });
        }
    }

    parts
}

fn cap_diff_string(diff: &str) -> String {
    let lines: Vec<&str> = diff.split('\n').collect();
    let total_lines = lines.len();
    let mut kept_count = total_lines.min(DIFF_MAX_LINES);
    let mut out = lines[..kept_count].join("\n");
    let mut cut_mid_line = false;

    // Match JS String.length (UTF-16 code units)
    let mut utf16_len = 0usize;
    let mut cut_byte = None;
    for (byte_idx, ch) in out.char_indices() {
        let u = ch.len_utf16();
        if utf16_len + u > DIFF_MAX_CHARS {
            cut_byte = Some(byte_idx);
            break;
        }
        utf16_len += u;
    }

    if let Some(byte_idx) = cut_byte {
        let slice = &out[..byte_idx];
        if let Some(last_break) = slice.rfind('\n') {
            if last_break > 0 {
                out = slice[..last_break].to_string();
            } else {
                out = slice.to_string();
                cut_mid_line = true;
            }
        } else {
            out = slice.to_string();
            cut_mid_line = true;
        }
        kept_count = out.split('\n').count();
    }

    let omitted = total_lines.saturating_sub(kept_count);
    if cut_mid_line {
        let more = if omitted > 0 {
            format!(", {omitted} more lines")
        } else {
            String::new()
        };
        return format!("{out}\n[diff truncated — line too long{more}]");
    }
    if omitted > 0 {
        return format!("{out}\n[diff truncated — {omitted} more lines]");
    }
    out
}

fn generate_capped_diff(
    old_content: &str,
    new_content: &str,
    context_lines: usize,
) -> (String, Option<usize>) {
    let old_lines = split_diff_lines(old_content);
    let new_lines = split_diff_lines(new_content);
    let parts = diff_line_slices(&old_lines, &new_lines);

    let max_line_num = old_content
        .split('\n')
        .count()
        .max(new_content.split('\n').count());
    let width = max_line_num.to_string().len();

    let mut output: Vec<String> = Vec::new();
    let mut old_line_num = 1usize;
    let mut new_line_num = 1usize;
    let mut last_was_change = false;
    let mut first_changed_line: Option<usize> = None;

    for (i, part) in parts.iter().enumerate() {
        match part.kind {
            DiffKind::Added | DiffKind::Removed => {
                if first_changed_line.is_none() {
                    first_changed_line = Some(new_line_num);
                }
                for token in &part.lines {
                    let line = strip_line_newline(token);
                    if part.kind == DiffKind::Added {
                        output.push(format!("+{new_line_num:>width$} {line}"));
                        new_line_num += 1;
                    } else {
                        output.push(format!("-{old_line_num:>width$} {line}"));
                        old_line_num += 1;
                    }
                }
                last_was_change = true;
            }
            DiffKind::Equal => {
                let next_is_change = i + 1 < parts.len()
                    && matches!(parts[i + 1].kind, DiffKind::Added | DiffKind::Removed);
                if last_was_change || next_is_change {
                    let raw = &part.lines;
                    let skip_start = if !last_was_change {
                        raw.len().saturating_sub(context_lines)
                    } else {
                        0
                    };
                    let mut slice = &raw[skip_start..];
                    let mut skip_end = 0usize;
                    if !next_is_change && slice.len() > context_lines {
                        skip_end = slice.len() - context_lines;
                        slice = &slice[..context_lines];
                    }
                    if skip_start > 0 {
                        output.push(format!(" {:>width$} ...", ""));
                        old_line_num += skip_start;
                        new_line_num += skip_start;
                    }
                    for token in slice {
                        let line = strip_line_newline(token);
                        output.push(format!(" {old_line_num:>width$} {line}"));
                        old_line_num += 1;
                        new_line_num += 1;
                    }
                    if skip_end > 0 {
                        output.push(format!(" {:>width$} ...", ""));
                        old_line_num += skip_end;
                        new_line_num += skip_end;
                    }
                } else {
                    old_line_num += part.lines.len();
                    new_line_num += part.lines.len();
                }
                last_was_change = false;
            }
        }
    }

    (cap_diff_string(&output.join("\n")), first_changed_line)
}

// ---------------------------------------------------------------------------
// Main handler: fs.edit_text
// ---------------------------------------------------------------------------

pub fn handle_edit_text(
    params: EditTextParams,
    cancel: &AtomicBool,
) -> Result<EditTextResult, SepError> {
    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "edit_text cancelled"));
    }
    let resolved = resolve_execd_path(&params.path)?;
    // Stat before open so directories consistently return EISDIR on Windows as well as POSIX.
    let meta = fs::metadata(&resolved).map_err(SepError::from_io)?;
    if meta.is_dir() {
        return Err(SepError::new(
            "EISDIR",
            format!("path is a directory: {}", params.path),
        ));
    }
    let original_size = meta.len();
    if original_size > MAX_EDIT_FILE_BYTES {
        return Err(SepError::new(
            "EFBIG",
            format!(
                "File too large for in-place text edit ({} bytes): {}",
                original_size, params.path
            ),
        ));
    }

    let file = fs::File::open(&resolved).map_err(SepError::from_io)?;
    let mut raw_bytes = Vec::with_capacity(original_size.min(MAX_EDIT_FILE_BYTES) as usize);
    file.take(MAX_EDIT_FILE_BYTES + 1)
        .read_to_end(&mut raw_bytes)
        .map_err(SepError::from_io)?;
    if raw_bytes.len() as u64 > MAX_EDIT_FILE_BYTES {
        return Err(SepError::new(
            "EFBIG",
            format!(
                "File too large for in-place text edit (>{} bytes): {}",
                MAX_EDIT_FILE_BYTES, params.path
            ),
        ));
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "edit_text cancelled"));
    }

    let original_sha256 = sha256_hex(&raw_bytes);
    if let Some(ref expected) = params.expected_sha256 {
        if !expected.eq_ignore_ascii_case(&original_sha256) {
            return Err(SepError::new(
                "ECONFLICT",
                "File was modified externally while waiting to apply edit; re-read it and try again.",
            ));
        }
    }

    let raw_content = String::from_utf8(raw_bytes).map_err(|_| {
        SepError::new(
            "EINVAL",
            format!("File is not valid UTF-8 text: {}", params.path),
        )
    })?;

    let (bom, content) = strip_bom(&raw_content);
    let original_ending = detect_line_ending(content);
    let normalized_content = normalize_to_lf(content);
    let normalized_old = normalize_to_lf(&params.old_text);
    let normalized_new = normalize_to_lf(&params.new_text);

    let outcome = replace_with_fallback(&normalized_content, &normalized_old, &normalized_new)?;
    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "edit_text cancelled"));
    }

    if normalized_content == outcome.content {
        return Err(SepError::new(
            "EEDIT_NOOP",
            "No change produced: newText is identical to oldText; provide a newText that differs.",
        ));
    }

    let context_lines = params.context_lines.unwrap_or(DEFAULT_CONTEXT_LINES);
    let (diff, first_changed_line) =
        generate_capped_diff(&normalized_content, &outcome.content, context_lines);
    let final_content = format!("{bom}{}", restore_line_endings(&outcome.content, original_ending));
    let is_shuvix_md = detect_shuvix_frontmatter(&final_content);

    if params.dry_run {
        return Ok(EditTextResult {
            diff,
            first_changed_line,
            replacer_name: outcome.replacer_name.into(),
            applied: false,
            content_sha256: original_sha256,
            file_size: original_size,
            mtime_ms: metadata_mtime_ms(&meta),
            is_shuvix_md,
        });
    }

    if cancel.load(Ordering::Relaxed) {
        return Err(SepError::new("CANCELLED", "edit_text cancelled"));
    }

    let final_bytes = final_content.as_bytes();
    let mut out_file = OpenOptions::new()
        .write(true)
        .truncate(true)
        .open(&resolved)
        .map_err(SepError::from_io)?;
    out_file.write_all(final_bytes).map_err(SepError::from_io)?;
    out_file.flush().map_err(SepError::from_io)?;
    let new_meta = out_file.metadata().map_err(SepError::from_io)?;

    Ok(EditTextResult {
        diff,
        first_changed_line,
        replacer_name: outcome.replacer_name.into(),
        applied: true,
        content_sha256: sha256_hex(final_bytes),
        file_size: final_bytes.len() as u64,
        mtime_ms: metadata_mtime_ms(&new_meta),
        is_shuvix_md,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "shuvix-edit-ops-{}-{}",
            name,
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn edit_text_dry_run_and_apply_with_sha256_guard() {
        let dir = temp_dir("basic");
        let p = dir.join("sample.ts");
        fs::write(&p, "\u{feff}const a = 1;\r\nconst b = 2;\r\n").unwrap();
        let cancel = AtomicBool::new(false);

        let preview = handle_edit_text(
            EditTextParams {
                path: p.to_string_lossy().into_owned(),
                old_text: "const b = 2;".into(),
                new_text: "const b = 3;".into(),
                dry_run: true,
                expected_sha256: None,
                context_lines: None,
            },
            &cancel,
        )
        .unwrap();
        assert!(!preview.applied);
        assert_eq!(preview.replacer_name, "Exact");
        assert_eq!(preview.first_changed_line, Some(2));
        assert!(preview.diff.contains("-2 const b = 2;"));
        assert!(preview.diff.contains("+2 const b = 3;"));
        // File untouched during dry_run
        assert_eq!(
            fs::read_to_string(&p).unwrap(),
            "\u{feff}const a = 1;\r\nconst b = 2;\r\n"
        );

        // Wrong expected_sha256 rejects with ECONFLICT
        let conflict = handle_edit_text(
            EditTextParams {
                path: p.to_string_lossy().into_owned(),
                old_text: "const b = 2;".into(),
                new_text: "const b = 3;".into(),
                dry_run: false,
                expected_sha256: Some("0".repeat(64)),
                context_lines: None,
            },
            &cancel,
        )
        .unwrap_err();
        assert_eq!(conflict.code, "ECONFLICT");

        // Matching expected_sha256 applies and preserves BOM + CRLF
        let applied = handle_edit_text(
            EditTextParams {
                path: p.to_string_lossy().into_owned(),
                old_text: "const b = 2;".into(),
                new_text: "const b = 3;".into(),
                dry_run: false,
                expected_sha256: Some(preview.content_sha256),
                context_lines: None,
            },
            &cancel,
        )
        .unwrap();
        assert!(applied.applied);
        assert!(!applied.is_shuvix_md);
        assert_eq!(
            fs::read_to_string(&p).unwrap(),
            "\u{feff}const a = 1;\r\nconst b = 3;\r\n"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn replacer_chain_covers_all_six_levels() {
        // 2. UnicodeNormalized (smart quotes + multi-byte UTF-8)
        let r2 = replace_with_fallback("prefix \u{201C}你好\u{201D} suffix", "\"你好\"", "\"世界\"")
            .unwrap();
        assert_eq!(r2.replacer_name, "UnicodeNormalized");
        assert_eq!(r2.content, "prefix \"世界\" suffix");

        // 3. LineTrimmed (trailing spaces on line 1 prevented Exact match on multi-line span)
        let r3 = replace_with_fallback("foo   \nbar\n", "foo\nbar", "FOO\nbar").unwrap();
        assert_eq!(r3.replacer_name, "LineTrimmed");
        assert_eq!(r3.content, "FOO\nbar\n");

        // 4. WhitespaceNormalized
        let r4 = replace_with_fallback("let   x  =\n  42;", "let x = 42;", "let x = 99;").unwrap();
        assert_eq!(r4.replacer_name, "WhitespaceNormalized");
        assert_eq!(r4.content, "let x = 99;");

        // 5. IndentationFlexible (WhitespaceNormalized finds 2 matches, IndentationFlexible disambiguates by indent pattern)
        let r5 = replace_with_fallback(
            "fn a() {\n  if ok {\n  run();\n  }\n}\nfn b() {\n    if ok {\n        run();\n    }\n}",
            "if ok {\n  run();\n}",
            "if ok {\n    walk();\n}",
        )
        .unwrap();
        assert_eq!(r5.replacer_name, "IndentationFlexible");
        assert!(r5.content.contains("walk();"));

        // 6. BlockAnchor
        let r6 = replace_with_fallback(
            "start_anchor\n  actual_middle_line()\nend_anchor",
            "start_anchor\n  actual_midle_line()\nend_anchor",
            "start_anchor\n  replaced()\nend_anchor",
        )
        .unwrap();
        assert_eq!(r6.replacer_name, "BlockAnchor");
        assert!(r6.content.contains("replaced()"));
    }
}
