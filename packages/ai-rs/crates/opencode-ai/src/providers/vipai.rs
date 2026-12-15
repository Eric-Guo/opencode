//! VIPAI image generation and editing.
pub use crate::protocols::vipai_images::VipaiImageOptions;
use crate::provider::{AuthSource, Provider};

define_provider_handle! {
    /// VIPAI image provider.
    pub struct Vipai;
}
impl_provider_default_from_env!(Vipai);
impl_provider_image!(Vipai);

impl Vipai {
    /// Read the endpoint from VIPAI_BASE_URL and authenticate with VIPAI_API_KEY.
    pub fn from_env() -> Self {
        let base = std::env::var("VIPAI_BASE_URL")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| "https://new.vipai.me/v1".to_owned());
        Self::from_provider(
            Provider::builder("vipai")
                .base_url(base)
                .auth(AuthSource::bearer_env(["VIPAI_API_KEY"]))
                .api(crate::protocols::vipai_images::api())
                .build_builtin(),
        )
    }
}
