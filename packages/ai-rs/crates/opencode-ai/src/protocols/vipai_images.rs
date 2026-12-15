//! VIPAI uses numbered multipart edit fields and a separate Gemini sizing contract.
use super::openai_images;
use crate::api::Api;
use crate::error::{AiError, Result};
use crate::media::image::{ImageRequest, ImageResponse};
use crate::media::multipart::MultipartForm;
use crate::media::protocol::{
    DecodeContext, ImageRouteProtocol, MediaBody, MediaIdentity, MediaMode, MediaProtocolKind,
    image_output, inline_bytes,
};
use crate::schema::media::MediaAsset;
use crate::schema::options::deep_merge_json;
use crate::transport::{BoxFuture, ExecutedResponse};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::Arc;

const ROUTE: MediaIdentity = MediaIdentity::new("vipai-images", "VIPAI Images", "vipai");

#[derive(Default, Debug, Clone, Serialize, Deserialize)]
/// VIPAI generation and editing settings.
#[non_exhaustive]
pub struct VipaiImageOptions {
    /// Pixel dimensions or a size alias.
    pub size: Option<String>,
    /// GPT Image quality tier.
    pub quality: Option<String>,
    /// Visual style for generation or Gemini editing.
    pub style: Option<String>,
    /// Optional mask for Gemini image editing.
    pub mask: Option<MediaAsset>,
}

impl VipaiImageOptions {
    /// Create a new `VipaiImageOptions`.
    pub fn new() -> Self {
        Self::default()
    }

    /// Set size.
    pub fn size(mut self, size: impl Into<String>) -> Self {
        self.size = Some(size.into());
        self
    }

    /// Set quality.
    pub fn quality(mut self, quality: impl Into<String>) -> Self {
        self.quality = Some(quality.into());
        self
    }

    /// Set style.
    pub fn style(mut self, style: impl Into<String>) -> Self {
        self.style = Some(style.into());
        self
    }

    /// Set mask.
    pub fn mask(mut self, mask: MediaAsset) -> Self {
        self.mask = Some(mask);
        self
    }
}

pub struct VipaiImages;
pub fn api() -> Api {
    Api::image(ROUTE.id, Arc::new(VipaiImages))
}

fn size(value: &str, edit: bool) -> String {
    let key = value.to_lowercase().replace(char::is_whitespace, "");
    match key.as_str() {
        "16x9" | "16:9" | "3x2" | "3:2" => "1536x1024".into(),
        "1x1" | "1:1" | "square" => "1024x1024".into(),
        "9x16" | "9:16" | "portrait" => "1024x1536".into(),
        _ if edit => "auto".into(),
        _ => key,
    }
}

impl ImageRouteProtocol for VipaiImages {
    fn id(&self) -> &'static str {
        ROUTE.id
    }
    fn kind(&self) -> MediaProtocolKind {
        MediaProtocolKind::Inline
    }
    fn path(&self, r: &ImageRequest, _: MediaMode) -> String {
        if r.images.is_empty() {
            openai_images::PATH
        } else {
            openai_images::EDIT_PATH
        }
        .into()
    }
    fn encode_request(&self, r: &ImageRequest, _: MediaMode) -> Result<MediaBody> {
        let opts: VipaiImageOptions = serde_json::from_value(Value::Object(r.native_raw.clone()))
            .map_err(|e| AiError::invalid_request(e.to_string()))?;
        let model = r.model.id().as_str();
        let gemini = model.starts_with("gemini-");
        let edit = !r.images.is_empty();
        let n = r.n.map_or(1, |v| v.get());
        if n > 10 {
            return Err(AiError::invalid_request("n must be between 1 and 10"));
        }
        if gemini && n > 1 {
            return Err(AiError::new(
                crate::error::AiErrorReason::Unsupported {
                    operation: "media.n".into(),
                    provider: Some("vipai".into()),
                    route: Some(ROUTE.id.into()),
                },
                "VIPAI Gemini supports one image per request",
            ));
        }
        if gemini && opts.quality.is_some() {
            return Err(AiError::invalid_request(
                "quality is a GPT Image option; for Gemini use resolution",
            ));
        }
        if !edit && opts.mask.is_some() {
            return Err(AiError::invalid_request("A mask requires an input image"));
        }
        if !gemini
            && edit
            && (opts.mask.is_some() || r.images.len() > 1 || opts.style.is_some() || n != 1)
        {
            return Err(AiError::invalid_request(
                "GPT edits support one input image and no mask, style or batch",
            ));
        }
        if gemini && !edit && r.resolution.is_some() {
            return Err(AiError::invalid_request(
                "VIPAI Gemini resolution requires an input image",
            ));
        }
        if opts.size.is_some() && (r.aspect.is_some() || r.resolution.is_some()) {
            return Err(AiError::invalid_request(
                "Use size or aspect/resolution, not both",
            ));
        }
        let aspect = r.aspect.as_ref().map(|v| v.as_str());
        let pixels = (!gemini)
            .then(|| openai_images::pixel_size(r))
            .flatten()
            .and_then(|mut v| v.remove("size"));
        let size = pixels.unwrap_or_else(|| {
            json!(size(
                opts.size
                    .as_deref()
                    .or(aspect)
                    .unwrap_or(if edit { "16x9" } else { "1024x1024" }),
                edit
            ))
        });
        let quality = opts
            .quality
            .as_deref()
            .unwrap_or(if edit { "2k" } else { "auto" })
            .to_lowercase();
        let quality = match quality.as_str() {
            "1k" => "low",
            "hd" if edit => "low",
            "2k" => "medium",
            v => v,
        };
        let mut fields = serde_json::Map::new();
        fields.insert("model".into(), json!(model));
        fields.insert("prompt".into(), json!(r.prompt));
        if !edit || gemini {
            fields.insert("n".into(), json!(n));
        }
        if !edit || !gemini {
            fields.insert("size".into(), size);
        }
        if !gemini {
            fields.insert("quality".into(), json!(quality));
        }
        if !edit && !gemini || edit && gemini {
            fields.insert("response_format".into(), json!("url"));
        }
        if let Some(style) = opts.style {
            if gemini && !edit {
                fields.insert(
                    "prompt".into(),
                    json!(format!("{}\n\nStyle: {style}", r.prompt)),
                );
            } else {
                fields.insert("style".into(), json!(style));
            }
        }
        if gemini && edit {
            let ratio = match opts.size.as_deref().unwrap_or("16:9") {
                "1024x1024" | "square" => "1:1".into(),
                "1536x1024" => "3:2".into(),
                "1024x1536" => "2:3".into(),
                "portrait" => "9:16".into(),
                v => v.replace('x', ":"),
            };
            fields.insert("aspect_ratio".into(), json!(aspect.unwrap_or(&ratio)));
            fields.insert(
                "image_size".into(),
                json!(r.resolution.as_ref().map_or("4K", |v| v.as_str())),
            );
        }
        if let Some(body) = r.http.body_object()? {
            deep_merge_json(&mut fields, body.clone());
        }
        if !edit {
            return Ok(MediaBody::json(fields));
        }
        let mut form = MultipartForm::new();
        form.append_fields(fields, None, &[], None);
        for (i, image) in r.images.iter().enumerate() {
            let field = if i == 0 {
                "image".to_owned()
            } else {
                format!("image{i}")
            };
            form.add_file(
                field,
                format!("image-{i}"),
                image.media_type.clone(),
                inline_bytes(ROUTE.id, image)?,
            );
        }
        if let Some(mask) = opts.mask {
            form.add_file(
                "mask",
                "mask",
                mask.media_type.clone(),
                inline_bytes(ROUTE.id, &mask)?,
            );
        }
        Ok(MediaBody::multipart(form))
    }
    fn decode_inline(
        &self,
        response: ExecutedResponse,
        ctx: DecodeContext<ImageRequest>,
    ) -> BoxFuture<'static, Result<ImageResponse>> {
        Box::pin(async move {
            #[derive(Deserialize)]
            struct Doc {
                data: Vec<Item>,
            }
            #[derive(Deserialize)]
            struct Item {
                url: Option<String>,
                b64_json: Option<String>,
            }
            let (output, doc): (_, Doc) = ROUTE.decode_json(response).await?;
            let gemini = ctx.request.model.id().starts_with("gemini-");
            let mut images = Vec::new();
            for item in doc
                .data
                .into_iter()
                .take(if gemini { 1 } else { usize::MAX })
            {
                let url = item.url.as_deref().filter(|s| !s.is_empty());
                let parsed = url.and_then(|s| url::Url::parse(s).ok());
                let scheme = parsed.as_ref().map(url::Url::scheme);
                if gemini && scheme != Some("https") {
                    return Err(output.invalid("VIPAI Gemini returned no HTTPS image URL"));
                }
                if url.is_some() && !matches!(scheme, Some("https" | "http")) {
                    return Err(output.invalid("VIPAI returned an invalid image URL"));
                }
                images.push(image_output(
                    |msg| output.invalid(msg),
                    "VIPAI image",
                    item.b64_json.as_deref().filter(|_| url.is_none()),
                    url,
                    None,
                    None,
                    None,
                )?);
            }
            if images.is_empty() {
                return Err(output.invalid("VIPAI returned no images"));
            }
            Ok(ImageResponse {
                images,
                usage: None,
                native: None,
                warnings: None,
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::Vipai;
    #[test]
    fn generation_and_edits() {
        let provider = Vipai::from_env();
        let mut r = ImageRequest::new(provider.image("gpt-image-1"), "sky");
        let body = VipaiImages.encode_request(&r, MediaMode::Generate).unwrap();
        assert_eq!(body.json_object().unwrap()["size"], "1024x1024");
        let img = MediaAsset::from_bytes(vec![1, 2], "image/png");
        r.images = vec![img.clone(), img];
        assert!(VipaiImages.encode_request(&r, MediaMode::Generate).is_err());
        r.model = provider.image("gemini-test");
        assert!(matches!(
            VipaiImages.encode_request(&r, MediaMode::Generate).unwrap(),
            MediaBody::Multipart { .. }
        ));
    }
}
