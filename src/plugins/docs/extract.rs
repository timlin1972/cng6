//! 文件的文字與頁面圖片(都用外部程式, 會花時間, 要在 blocking thread 呼叫)
//!
//! - PDF: `pdftotext` 讀文字層; 幾乎沒有文字(掃描檔)時一頁一頁轉成圖片給 Tesseract 辨識
//! - 圖片: Tesseract(不是 PNG / JPEG / TIFF 的先用 ffmpeg 轉成 PNG)
//! - Office: 用 LibreOffice 轉成 PDF(和檔案 App 的預覽共用快取)再讀文字
//! - 文字檔: 直接讀
//! - 頁面圖片: PDF 用 `pdftoppm`, 圖片用 ffmpeg 縮小

use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// 文件種類(依副檔名)
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Pdf,
    Image,
    Office,
    Text,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Pdf => "pdf",
            Kind::Image => "image",
            Kind::Office => "office",
            Kind::Text => "text",
        }
    }
}

const IMAGE_EXT: &[&str] = &["jpg", "jpeg", "png", "webp", "gif", "tif", "tiff", "bmp"];
const OFFICE_EXT: &[&str] = &["doc", "docx", "xls", "xlsx", "ppt", "pptx", "odt", "ods", "odp", "rtf"];
const TEXT_EXT: &[&str] = &["txt", "md", "csv"];

/// 支援的文件種類; 其他檔案不收
pub fn kind_of(name: &str) -> Option<Kind> {
    let ext = name.rsplit_once('.')?.1.to_ascii_lowercase();
    let e = ext.as_str();
    if e == "pdf" {
        Some(Kind::Pdf)
    } else if IMAGE_EXT.contains(&e) {
        Some(Kind::Image)
    } else if OFFICE_EXT.contains(&e) {
        Some(Kind::Office)
    } else if TEXT_EXT.contains(&e) {
        Some(Kind::Text)
    } else {
        None
    }
}

/// 讀出來的文字與怎麼讀的
#[derive(Debug)]
pub struct Extracted {
    pub text: String,
    pub pages: u32,
    /// 用 OCR 讀的
    pub ocr: bool,
    /// 需要 OCR 但這台沒有 Tesseract
    pub need_ocr: bool,
}

/// PDF 每頁平均少於這麼多字(不含空白)就當作掃描檔
const MIN_CHARS_PER_PAGE: usize = 20;
/// OCR 最多辨識幾頁(太長的掃描檔只讀前面)
const MAX_OCR_PAGES: u32 = 40;

fn run(cmd: &mut Command) -> Result<Vec<u8>, String> {
    let name = format!("{:?}", cmd.get_program());
    let out = cmd.stdin(Stdio::null()).output().map_err(|e| format!("{name}: {e}"))?;
    if !out.status.success() {
        let err = String::from_utf8_lossy(&out.stderr);
        return Err(format!("{name}: {}", err.lines().last().unwrap_or("失敗")));
    }
    Ok(out.stdout)
}

/// Tesseract 可用的語言(繁中 + 英文, 有哪個用哪個); 沒有安裝時 None
pub fn ocr_langs() -> Option<String> {
    let out = Command::new("tesseract").arg("--list-langs").stdin(Stdio::null()).output().ok()?;
    // 新版印到 stdout, 舊版印到 stderr
    let all = format!("{}{}", String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
    let have: Vec<&str> = all.lines().map(str::trim).collect();
    let langs: Vec<&str> = ["chi_tra", "eng"].into_iter().filter(|l| have.contains(l)).collect();
    (!langs.is_empty()).then(|| langs.join("+"))
}

/// 一張圖片的文字
fn ocr_image(img: &Path, langs: &str) -> Result<String, String> {
    let out = run(Command::new("tesseract").arg(img).arg("-").args(["-l", langs, "--psm", "3"]))?;
    Ok(tidy_ocr(&String::from_utf8_lossy(&out)))
}

/// Tesseract 辨識中文時字和字之間常常多了空白: 兩邊都是中日韓文字的空白拿掉
fn tidy_ocr(s: &str) -> String {
    let cjk = |c: char| {
        ('\u{2E80}'..='\u{9FFF}').contains(&c)
            || ('\u{F900}'..='\u{FAFF}').contains(&c)
            || ('\u{FF00}'..='\u{FFEF}').contains(&c)
    };
    let chars: Vec<char> = s.chars().collect();
    let mut out = String::with_capacity(s.len());
    for (i, &c) in chars.iter().enumerate() {
        if c == ' ' {
            let prev = out.chars().last();
            let next = chars[i + 1..].iter().find(|&&x| x != ' ').copied();
            if prev.is_some_and(cjk) && next.is_some_and(cjk) {
                continue;
            }
        }
        out.push(c);
    }
    out.lines().map(str::trim_end).collect::<Vec<_>>().join("\n").trim().to_string()
}

/// 暫存資料夾(用完刪掉)
struct TempDir(PathBuf);

impl TempDir {
    fn new(base: &Path) -> Result<Self, String> {
        let d = base.join(format!(".work-{}-{}", std::process::id(), crate::util::random_hex(4)));
        std::fs::create_dir_all(&d).map_err(|e| format!("無法建立暫存資料夾: {e}"))?;
        Ok(Self(d))
    }
}

impl Drop for TempDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

pub fn pdf_pages(pdf: &Path) -> u32 {
    run(Command::new("pdfinfo").arg(pdf))
        .ok()
        .and_then(|o| {
            String::from_utf8_lossy(&o)
                .lines()
                .find_map(|l| l.strip_prefix("Pages:").and_then(|v| v.trim().parse().ok()))
        })
        .unwrap_or(0)
}

fn pdf_text(pdf: &Path, work: &Path) -> Result<Extracted, String> {
    let pages = pdf_pages(pdf);
    let text = String::from_utf8_lossy(&run(Command::new("pdftotext").args(["-enc", "UTF-8"]).arg(pdf).arg("-"))?)
        .replace('\u{c}', "\n")
        .trim()
        .to_string();
    let chars = text.chars().filter(|c| !c.is_whitespace()).count();
    if chars >= MIN_CHARS_PER_PAGE * pages.max(1) as usize {
        return Ok(Extracted { text, pages, ocr: false, need_ocr: false });
    }
    // 掃描檔: 一頁一頁辨識
    let Some(langs) = ocr_langs() else {
        return Ok(Extracted { text, pages, ocr: false, need_ocr: true });
    };
    let tmp = TempDir::new(work)?;
    let mut parts = Vec::new();
    for p in 1..=pages.clamp(1, MAX_OCR_PAGES) {
        let prefix = tmp.0.join(format!("p{p}"));
        let n = p.to_string();
        run(Command::new("pdftoppm")
            .args(["-r", "300", "-gray", "-png", "-singlefile", "-f", &n, "-l", &n])
            .arg(pdf)
            .arg(&prefix))?;
        let img = prefix.with_extension("png");
        parts.push(ocr_image(&img, &langs)?);
        let _ = std::fs::remove_file(&img);
    }
    Ok(Extracted { text: parts.join("\n\n"), pages, ocr: true, need_ocr: false })
}

fn image_text(img: &Path, work: &Path) -> Result<Extracted, String> {
    let Some(langs) = ocr_langs() else {
        return Ok(Extracted { text: String::new(), pages: 1, ocr: false, need_ocr: true });
    };
    let ext = img.extension().and_then(|e| e.to_str()).unwrap_or("").to_ascii_lowercase();
    let text = if ["png", "jpg", "jpeg", "tif", "tiff"].contains(&ext.as_str()) {
        ocr_image(img, &langs)?
    } else {
        let tmp = TempDir::new(work)?;
        let png = tmp.0.join("img.png");
        run(Command::new("ffmpeg")
            .args(["-v", "error", "-nostdin", "-y", "-i"])
            .arg(img)
            .args(["-frames:v", "1"])
            .arg(&png))?;
        ocr_image(&png, &langs)?
    };
    Ok(Extracted { text, pages: 1, ocr: true, need_ocr: false })
}

/// 讀出文件的文字。`work`: 放暫存檔的資料夾
pub fn extract(path: &Path, kind: Kind, work: &Path) -> Result<Extracted, String> {
    match kind {
        Kind::Pdf => pdf_text(path, work),
        Kind::Image => image_text(path, work),
        Kind::Office => {
            let pdf = crate::plugins::files::office::to_pdf(path)?;
            pdf_text(&pdf, work)
        }
        Kind::Text => {
            let b = std::fs::read(path).map_err(|e| format!("無法讀取: {e}"))?;
            Ok(Extracted { text: String::from_utf8_lossy(&b).into_owned(), pages: 0, ocr: false, need_ocr: false })
        }
    }
}

/// 某一頁的 JPEG(寬 `width` 像素), 存到 `out`。圖片只有第 1 頁
pub fn render_page(path: &Path, kind: Kind, page: u32, width: u32, out: &Path) -> Result<(), String> {
    if let Some(dir) = out.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let w = width.to_string();
    let tmp = out.with_extension("tmp.jpg");
    match kind {
        Kind::Pdf | Kind::Office => {
            let pdf =
                if kind == Kind::Office { crate::plugins::files::office::to_pdf(path)? } else { path.to_path_buf() };
            let n = page.to_string();
            let prefix = tmp.with_extension("");
            run(Command::new("pdftoppm")
                .args([
                    "-jpeg",
                    "-jpegopt",
                    "quality=82",
                    "-singlefile",
                    "-f",
                    &n,
                    "-l",
                    &n,
                    "-scale-to-x",
                    &w,
                    "-scale-to-y",
                    "-1",
                ])
                .arg(&pdf)
                .arg(&prefix))?;
            // pdftoppm 在 prefix 後面加 .jpg, 就是 tmp
            std::fs::rename(&tmp, out).map_err(|e| e.to_string())?;
        }
        Kind::Image => {
            if page != 1 {
                return Err("圖片只有一頁".into());
            }
            run(Command::new("ffmpeg")
                .args(["-v", "error", "-nostdin", "-y", "-i"])
                .arg(path)
                .args(["-frames:v", "1", "-vf", &format!("scale='min({w},iw)':-2"), "-q:v", "4"])
                .arg(&tmp))?;
            std::fs::rename(&tmp, out).map_err(|e| e.to_string())?;
        }
        Kind::Text => return Err("文字檔沒有頁面圖片".into()),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds() {
        assert_eq!(kind_of("a.PDF"), Some(Kind::Pdf));
        assert_eq!(kind_of("掃描.jpeg"), Some(Kind::Image));
        assert_eq!(kind_of("報價.xlsx"), Some(Kind::Office));
        assert_eq!(kind_of("notes.md"), Some(Kind::Text));
        assert_eq!(kind_of("song.mp3"), None);
        assert_eq!(kind_of("README"), None);
    }

    #[test]
    fn ocr_spaces_between_chinese_are_removed() {
        assert_eq!(tidy_ocr("報 價 單  Estimate\n總 計 2,408,608 元  \n"), "報價單  Estimate\n總計 2,408,608 元");
        assert_eq!(tidy_ocr("A B 中 文"), "A B 中文");
    }
}
