use image::imageops::FilterType;
use image::DynamicImage;

/// Upper bounds applied before decoding to reject decompression bombs.
pub const MAX_DIMENSION: u32 = 10_000;
pub const MAX_PIXELS: u64 = 40_000_000;

/// Encoded WebP variants for one uploaded image.
pub struct Variants {
    pub thumb: Vec<u8>,
    pub preview: Vec<u8>,
    pub full: Vec<u8>,
    pub width: u32,
    pub height: u32,
}

fn check_dimensions(width: u32, height: u32) -> anyhow::Result<()> {
    if width == 0 || height == 0 {
        anyhow::bail!("image has zero dimensions");
    }
    if width > MAX_DIMENSION
        || height > MAX_DIMENSION
        || u64::from(width) * u64::from(height) > MAX_PIXELS
    {
        anyhow::bail!(
            "image too large: {width}x{height} (max {MAX_DIMENSION}px per side, {MAX_PIXELS} pixels)"
        );
    }
    Ok(())
}

/// Decode an arbitrary image (jpeg/png/webp/gif/bmp) and emit three WebP
/// variants: 256px thumb (q60), 720px preview (q75), 1920px full (q85).
pub fn process(data: &[u8]) -> anyhow::Result<Variants> {
    // Read only the header first so an oversized image is rejected before the
    // pixel buffer is allocated.
    let reader = image::io::Reader::new(std::io::Cursor::new(data)).with_guessed_format()?;
    let (width, height) = reader.into_dimensions()?;
    check_dimensions(width, height)?;

    let img = image::load_from_memory(data)?;
    let width = img.width();
    let height = img.height();

    let thumb = encode_variant(&img, 256, 60.0);
    let preview = encode_variant(&img, 720, 75.0);
    let full = encode_variant(&img, 1920, 85.0);

    Ok(Variants {
        thumb,
        preview,
        full,
        width,
        height,
    })
}

fn encode_variant(img: &DynamicImage, max_dim: u32, quality: f32) -> Vec<u8> {
    let resized = if img.width() > max_dim || img.height() > max_dim {
        img.resize(max_dim, max_dim, FilterType::Lanczos3)
    } else {
        img.clone()
    };
    let rgba = resized.to_rgba8();
    let (w, h) = rgba.dimensions();
    let encoder = webp::Encoder::from_rgba(rgba.as_raw(), w, h);
    let encoded = encoder.encode(quality);
    encoded.to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageFormat, ImageOutputFormat, RgbaImage};
    use std::io::Cursor;

    fn gradient_png(width: u32, height: u32) -> Vec<u8> {
        let mut img = RgbaImage::new(width, height);
        for (x, y, pixel) in img.enumerate_pixels_mut() {
            *pixel = image::Rgba([
                (x * 255 / width.max(1)) as u8,
                (y * 255 / height.max(1)) as u8,
                128,
                255,
            ]);
        }
        let mut png = Vec::new();
        DynamicImage::ImageRgba8(img)
            .write_to(&mut Cursor::new(&mut png), ImageOutputFormat::Png)
            .expect("encode fixture png");
        png
    }

    fn assert_webp(bytes: &[u8]) -> DynamicImage {
        assert!(bytes.len() > 12, "webp output too small");
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(&bytes[8..12], b"WEBP");
        image::load_from_memory_with_format(bytes, ImageFormat::WebP).expect("decode webp")
    }

    #[test]
    fn emits_three_webp_variants_bounded_by_max_dimension() {
        let png = gradient_png(2000, 1000);
        let variants = process(&png).expect("process image");
        assert_eq!((variants.width, variants.height), (2000, 1000));

        let thumb = assert_webp(&variants.thumb);
        assert!(thumb.width() <= 256 && thumb.height() <= 256);
        assert_eq!((thumb.width(), thumb.height()), (256, 128));

        let preview = assert_webp(&variants.preview);
        assert_eq!((preview.width(), preview.height()), (720, 360));

        let full = assert_webp(&variants.full);
        assert_eq!((full.width(), full.height()), (1920, 960));

        assert!(variants.thumb.len() < variants.full.len());
    }

    #[test]
    fn small_images_are_not_upscaled() {
        let png = gradient_png(100, 80);
        let variants = process(&png).expect("process image");
        assert_eq!((variants.width, variants.height), (100, 80));
        for bytes in [&variants.thumb, &variants.preview, &variants.full] {
            let decoded = assert_webp(bytes);
            assert_eq!((decoded.width(), decoded.height()), (100, 80));
        }
    }

    #[test]
    fn rejects_non_image_bytes() {
        assert!(process(b"not an image").is_err());
    }

    #[test]
    fn enforces_dimension_and_pixel_limits() {
        assert!(check_dimensions(1920, 1080).is_ok());
        assert!(check_dimensions(10_000, 4_000).is_ok());
        assert!(check_dimensions(0, 100).is_err());
        assert!(check_dimensions(10_001, 10).is_err());
        assert!(check_dimensions(10, 10_001).is_err());
        // Within per-side limit but over the pixel budget (e.g. 8000x8000).
        assert!(check_dimensions(8_000, 8_000).is_err());
    }
}
