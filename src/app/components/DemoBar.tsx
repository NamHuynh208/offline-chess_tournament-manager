import { withBase } from "@/lib/base-path";

// CSS để tại đây vì chỉ bản demo cần: màn hình chiếu cao đúng 100dvh nên phải nhường chỗ cho thanh này.
const css = `
.demo-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px 16px; padding: 6px 16px; background: #1d1d1f; color: #f5f5f7; font-size: 13px; line-height: 1.4; }
.demo-bar a, .demo-bar button { font-weight: 600; text-decoration: underline; text-underline-offset: 3px; }
.demo-bar button { min-height: 32px; white-space: nowrap; }
.demo-bar .demo-login, body:has(.login-page) .demo-bar .demo-note { display: none; }
body:has(.login-page) .demo-bar .demo-login { display: inline; }
body:has(> .projector) { display: flex; flex-direction: column; height: 100dvh; }
body > .projector { flex: 1; height: auto; min-height: 0; }
@media print { .demo-bar { display: none; } }
`;

export default function DemoBar() {
  return (
    <aside aria-label="Bản demo" className="demo-bar">
      <style>{css}</style>
      <span className="demo-note"><strong>Bản demo</strong> với dữ liệu mẫu. Cứ thử nhập kết quả, chỉ mình bạn thấy thay đổi.</span>
      <span className="demo-login"><strong>Bản demo</strong> không cần tài khoản: <a href={withBase("/technical")}>vào xem ngay</a>. Đừng nhập mật khẩu thật.</span>
      <form action={withBase("/reset")} method="post"><button>Làm lại từ đầu</button></form>
    </aside>
  );
}
