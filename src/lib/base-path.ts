/** Đường dẫn gốc của bản build: "" bình thường, "/demo" cho bản demo (next.config.ts). redirect()/router của Next tự thêm, còn fetch và thẻ <a>/<img> thì không. */
export const BASE_PATH = process.env.NEXT_PUBLIC_BASE_PATH ?? "";
export const withBase = (path: string) => (path.startsWith("/") ? BASE_PATH + path : path);
