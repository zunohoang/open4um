# Phạm vi sửa lỗi chức năng QA — 30/11/2026

Nhánh: `feature/qa-functional-fixes`, tách từ `develop`.

## Đã xử lý

- #1: đưa tài liệu nguồn vào prompt chat; không cưỡng chế AI chép đúng đáp án.
- #2: giữ ảnh, shape/text người dùng thêm, cùng vị trí/định dạng của component trùng ID khi dựng lại slide; giữ textFormats khi nội dung không đổi. Nhân bản slide/bài giảng giữ cấu trúc ID template để không sinh trùng các khối chữ ở lần sửa AI tiếp theo. Giữ ID slide khi cập nhật. Luồng đổi màu và thêm hint sẵn có được giữ nguyên.
- #5: hiển thị thời gian bản nháp, phiên bản gốc và phiên bản server; bản nháp khác phiên bản server phải xác nhận ghi đè thêm một lần. Server đã có kiểm tra revision khi lưu, giữ nguyên cơ chế này. Nháp lưu thêm savedBy để editor khôi phục nháp của chính mình; áp quyền hiện tại từ server khi khôi phục và xóa trạng thái hộp thoại khi tải bài khác.
- #6: so sánh màu với mặc định tương ứng từng loại đối tượng/thuộc tính của theme cũ; giữ cả màu trắng tự chọn, không so với tập màu chung.
- #7: lỗi mạng khi logout vẫn xóa phiên trên trình duyệt, về trang chủ; giữ kiểm tra thay đổi chưa lưu.
- #8: Enter không gửi chat/wizard khi IME đang composition.
- #9: popup màu dùng portal, theo vị trí nút, giữ vùng chọn và đóng khi click ngoài/Escape. Bo góc 0 nhất quán canvas/thumbnail/presentation/export.
- #10: render export ở cùng CSS width với canvas, đặt kích thước canvas đầu ra cố định, tăng độ phân giải qua pixelRatio; PNG được xác minh đúng 2560×1440. Chế độ chỉ xem cũng cung cấp kích thước canvas đang hiển thị cho export.
- #12: nhãn thiết kế thể hiện cỡ chữ thích ứng.
- #13: dùng Lora/Dancing Script đã cài và có subset tiếng Việt, giữ khóa font cũ để đọc bài đã lưu.
- #15: thêm snap target cạnh/tâm đối tượng, giữ giới hạn slide và command Undo khi kéo.
- #16: chặn chữ ở ô cỡ font, cảnh báo và giữ giá trị cũ khi input không hợp lệ.
- #17: lời chào render riêng trước lịch sử, không thêm vào lịch sử server.
- #18: báo số ký tự bị cắt khi paste quá giới hạn, tính cả phần đang bôi chọn.
- #22: chủ sở hữu chia sẻ theo email, đổi viewer/editor và thu hồi. Thư viện có mục được chia sẻ. Viewer chỉ xem/chọn slide/trình chiếu/export; các công cụ sửa bị khóa, không autosave/bản nháp; trình chiếu bắt đầu đúng slide đang chọn. Server chặn ghi, AI và quản lý chia sẻ của viewer. Editor lưu/chỉnh slide và dùng AI chat bằng credit của mình. Chỉ owner quản lý chia sẻ, di chuyển, nhân bản cả bài, xóa/khôi phục và tạo lại toàn bài/dàn ý.

## Chủ động không thêm code

- #3, #4: chất lượng và phạm vi nội dung do AI sinh; không thêm chunk/retry/validator để ép mô hình.
- #11: tên cột hiện tại khớp UC031; tạo dàn ý có 0 slide là hợp lý.
- #14: trần 95% và giữ nguyên cỡ chữ khi kéo góc không được SRS quy định. Code hiện tại resize cạnh ngang đã không lấy tọa độ y của con trỏ để tính top. Không thay đổi hành vi có chủ đích.
- #19: độ trễ nhà cung cấp AI; không thêm queue/retry hay đổi timeout, không có SLA tương ứng trong SRS.
- #20: khác câu chữ nhưng đúng hành vi; không sửa theo cách diễn đạt riêng của test case.
- #21: OTP test/Jenkins là điều kiện môi trường kiểm thử. Editor đã chọn slide đầu/gần nhất theo UC009; không thêm trạng thái không chọn slide chỉ để phục vụ test.

## Kiểm tra thủ công còn cần trên dev

1. Thêm ảnh/shape/text thủ công, sửa chữ bằng AI, kiểm tra ảnh và định dạng còn sau tải lại. Đổi màu bằng AI vẫn áp dụng được.
2. Hai trình duyệt: tạo nháp offline ở A, sửa và lưu ở B, mở A; kiểm tra thông tin phiên bản và bước xác nhận ghi đè.
3. Logout offline; xác nhận token được xóa và về trang chủ. Kiểm tra bảo vệ thay đổi chưa lưu.
4. Bộ gõ Telex: Enter đầu tiên chốt composition, Enter tiếp theo mới gửi chat/wizard.
5. Mở bảng màu ở các viewport; chọn màu cho đoạn bôi đen; Escape/click ngoài đóng popup. Bo góc 0 và màu tùy chỉnh phải còn sau F5.
6. So sánh export với canvas cùng slide có văn bản tiếng Việt dài. Kiểm tra Lora/Dancing Script, snap guide/Undo, ô cỡ chữ và paste vượt 10.000 ký tự.
7. Hai tài khoản: owner chia sẻ viewer, viewer mở/xuất/trình chiếu và không có request autosave. Đổi editor để sửa; thu hồi rồi mở lại phải báo không có quyền và về thư viện.

## Triển khai

Migration `20261130_lecture_sharing_index` thêm index truy vấn bài được chia sẻ; không sửa dữ liệu bài cũ. Chạy qua migration runner hiện có khi triển khai.

## Kết quả kiểm tra sâu trên local

- **297 unit/route test + 15 integration test = 312/312 pass, 30 suite**. Integration dùng MongoDB/Redis thật trong container riêng, xác thực JWT thật. Fixture integration cũ đã bổ sung sessionId/tokenVersion đúng middleware hiện hành.
- Kiểm tra cấp viewer → editor → thu hồi; viewer không ghi/không mất credit; editor không sửa owner hoặc tự cấp quyền; bài trong thùng rác không xuất hiện; hai lượt lưu cùng revision chỉ một lượt thành công.
- **13/13 kịch bản Chrome headless pass** trên frontend Vite thật với API giả lập local, không kết nối API dev/production: khóa quyền viewer/no autosave; popup 1280/1440/1920; cỡ chữ và bo góc 0; Enter khi composition; lời chào; nháp cũ xác nhận hai bước; nháp editor; màu trắng; PNG/kết quả xuống dòng; paste vượt giới hạn có bôi chọn; snap/Undo; logout lỗi mạng; quản lý chia sẻ; tô màu đoạn chọn; viewer xuất PDF/trình chiếu.
- PNG tải thật đúng **2560×1440**, số dòng văn bản bằng canvas. PDF tải thật được pypdf xác nhận **2 trang, tỷ lệ 16:9**.
- Build và lint client/server pass. Không gọi AI thật; IME kiểm tra bằng sự kiện composition mô phỏng. Chưa deploy hoặc chạy smoke test trên dev.

### Chạy lại

```powershell
# Backend: Docker đang chạy; các container kiểm thử được tạo riêng.
cd server
npm.cmd test -- tests/unit tests/integration/lectures/lectures.test.ts --silent

# Frontend: terminal thứ nhất, từ thư mục repo.
$env:VITE_API_BASE_URL='http://127.0.0.1:5199/api/v1'
npm.cmd --prefix client run dev -- --host 127.0.0.1 --port 5187 --strictPort

# Terminal thứ hai, từ thư mục repo. Playwright chỉ là công cụ QA tạm,
# không thêm vào dependency của ứng dụng; Chrome hiện có trên máy được sử dụng.
npm.cmd install --prefix tmp/qa-browser --no-package-lock --no-save playwright
$env:NODE_PATH=(Resolve-Path 'tmp/qa-browser/node_modules').Path
node client/tests/browser/qaFunctional.cjs
```

Có thể đặt `QA_CHROME_PATH` khi Chrome ở vị trí khác; `QA_CASE` lọc tên kịch bản. Kết quả JSON, screenshot và PDF ở `tmp/qa-functional-review-2026-11-30/` (được Git ignore).
