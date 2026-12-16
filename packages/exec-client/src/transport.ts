/**
 * Transport-agnostic full-duplex byte stream abstraction for SEP v1.
 * Implemented by:
 *  - Desktop LocalExecDriver (child_process stdin/stdout)
 *  - Desktop UnkernelExecDriver (AF_VSOCK / TCP stream or vm.spawn)
 *  - iOS UnkernelDriver (Web ReadableStream / WritableStream from vm.spawn)
 *  - Future Docker / SSH drivers
 */
export interface ByteDuplex {
  write(chunk: Uint8Array): void | Promise<void>
  onData(listener: (chunk: Uint8Array) => void): () => void
  onClose(listener: (reason?: string) => void): () => void
  close(): void | Promise<void>
}
