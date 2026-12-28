/**
 * 自定义经验弹窗拖入 Markdown 文档解析的通用限制，引擎与页面共用。
 */

/** 单个 Markdown 文档大小上限：200 KB（页面读取前按 File.size 检查）。 */
export const MARKDOWN_EXPERIENCE_MAX_BYTES = 200 * 1024;
/** 单个 Markdown 文档字符上限（引擎送入模型前检查）。 */
export const MARKDOWN_EXPERIENCE_MAX_CHARS = 60_000;

const MARKDOWN_FILE_NAME_PATTERN = /\.(md|markdown)$/i;

/** 是否为可解析的 Markdown 文件名（仅接受 .md / .markdown 扩展名）。 */
export function isMarkdownFileName(name: string): boolean {
  return MARKDOWN_FILE_NAME_PATTERN.test(name.trim());
}

/** 把字节数格式化为便于阅读的大小（如 12 KB、1.2 MB）。 */
export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(Number.isFinite(bytes) ? bytes : 0))} B`;
  }
  if (bytes < 1024 * 1024) {
    const kb = bytes / 1024;
    return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
