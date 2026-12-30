//! Control plane with trusted identity/signaling, PostgreSQL replicas, and optional Web hosting.
mod ai_usage;
mod api;
pub mod auth;
pub mod billing;
mod cloud_agent;
mod cloud_meter;
mod cloudflare_turn;
pub mod config;
pub mod error;
pub mod github_app;
mod history;
mod hub;
mod maintenance;
mod network_configuration;
mod peers;
mod prompt_snippets;
pub mod push;
mod remote_mcp;
pub mod request_id;
mod search;
mod site;
mod site_usage;
mod sync_changes;
mod turn_settings;
mod turn_usage;
mod web_assets;
mod websocket;

pub use web_assets::WebAssets;

use actix_web::{web, web::ServiceConfig};
use config::ServerConfig;
use deskfleet_control_store::ControlStore;
use deskfleet_protocol::{HealthResponse, control::ControlMessage};
use error::Result;

pub(crate) fn initialize_tls_provider() {
    // An embedding application can install its own provider before starting the server.
    let _ = rustls::crypto::aws_lc_rs::default_provider().install_default();
}

#[test]
fn outbound_tls_prefers_hybrid_key_exchange() {
    initialize_tls_provider();
    let provider = rustls::crypto::CryptoProvider::get_default().unwrap();
    assert_eq!(
        provider.kx_groups[0].name(),
        rustls::NamedGroup::X25519MLKEM768
    );
}

pub struct AppState {
    pub store: ControlStore,
    pub config: ServerConfig,
    pub auth: auth::AuthService,
    pub billing: billing::BillingService,
    pub(crate) eve: Option<cloud_agent::EveClient>,
    pub(crate) super_agent_rollout: cloud_agent::Rollout,
    _cloud_meter: Option<crate::cloud_meter::Collector>,
    pub push: push::PushService,
    push_queue: Option<push::Queue>,
    hub: hub::Hub,
    routing: hub::Router,
    _maintenance: maintenance::Maintenance,
    _turn_usage: Option<turn_usage::Collector>,
    cloudflare_turn: cloudflare_turn::Service,
    _billing_worker: billing::BillingWorker,
}
impl AppState {
    pub async fn new(config: ServerConfig) -> Result<Self> {
        Self::with_cloudflare_service(config, cloudflare_turn::Service::new).await
    }

    async fn with_cloudflare_service(
        config: ServerConfig,
        make_service: impl FnOnce(ControlStore) -> Result<cloudflare_turn::Service>,
    ) -> Result<Self> {
        initialize_tls_provider();
        let store = ControlStore::connect(&config.database_url)
            .await?
            .with_hosted_mode(config.billing.hosted);
        turn_settings::initialize(&store, &config).await?;
        let cloudflare_turn = make_service(store.clone())?;
        let auth = auth::AuthService::new(config.auth.clone())?;
        let billing =
            billing::BillingService::new(config.billing.clone(), config.auth.web_url.clone())?;
        let push = push::PushService::new(config.push.clone()).await?;
        let super_agent_rollout = cloud_agent::Rollout::new(
            config.billing.statsig_server_key.as_deref(),
            config.billing.statsig_environment.as_deref(),
        );
        let eve = cloud_agent::EveClient::from_env()?;
        let cloud_meter = eve
            .clone()
            .map(|client| crate::cloud_meter::start(store.clone(), client));
        let billing_worker = billing.start_worker(store.clone());
        let turn_usage = config
            .turn_usage_redis_url
            .as_deref()
            .map(|url| turn_usage::Collector::start(store.clone(), url))
            .transpose()
            .map_err(|error| error::ApiError::bad(error.to_string()))?;
        let (hub, routing) = hub::Hub::connect(store.clone()).await?;
        let maintenance = maintenance::Maintenance::start(store.clone());
        let push_queue = push.is_enabled().then(push::Queue::start);
        Ok(Self {
            store,
            config,
            auth,
            billing,
            push,
            push_queue,
            hub,
            routing,
            _maintenance: maintenance,
            _turn_usage: turn_usage,
            cloudflare_turn,
            _billing_worker: billing_worker,
            eve,
            super_agent_rollout,
            _cloud_meter: cloud_meter,
        })
    }
    async fn notify_team(&self, team: &str, message: ControlMessage) -> Result<()> {
        let users = self.store.team_user_ids(team).await?;
        self.hub.notify_users(&users, message).await
    }

    /// Stop realtime routing, close local control sockets, and release this
    /// process's PostgreSQL node lease so surviving instances stop routing to it.
    pub async fn shutdown(&self) {
        self.routing.stop().await;
        self.hub.shutdown().await;
    }
}
pub fn configure(config: &mut ServiceConfig) {
    config.app_data(
        web::JsonConfig::default()
            .limit(64 * 1024 * 1024)
            .error_handler(|_, _| error::ApiError::bad("invalid or oversized JSON body").into()),
    );
    config.app_data(
        web::QueryConfig::default()
            .error_handler(|_, _| error::ApiError::bad("invalid query parameters").into()),
    );
    config.route("/healthz", web::get().to(health));
    config.service(
        web::scope("/api")
            .wrap(actix_web::middleware::from_fn(request_id::middleware))
            .configure(auth::configure)
            .configure(billing::configure)
            .configure(cloud_agent::configure)
            .configure(github_app::configure)
            .configure(prompt_snippets::configure)
            .configure(push::configure)
            .route("/site", web::get().to(site::public_settings))
            .route(
                "/network-configuration",
                web::get().to(network_configuration::read),
            )
            .route("/admin/site-settings", web::get().to(site::admin_settings))
            .route("/admin/usage-trends", web::get().to(site_usage::read))
            .route(
                "/admin/site-settings",
                web::patch().to(site::update_settings),
            )
            .route("/admin/turn-settings", web::get().to(turn_settings::read))
            .route(
                "/admin/cloudflare-turn-settings",
                web::get().to(cloudflare_turn::read),
            )
            .route(
                "/admin/cloudflare-turn-settings",
                web::patch().to(cloudflare_turn::update),
            )
            .route(
                "/admin/turn-settings",
                web::patch().to(turn_settings::update),
            )
            .route("/teams", web::get().to(api::teams))
            .route("/teams", web::post().to(api::create_team))
            .route("/teams/{teamId}", web::patch().to(api::rename_team))
            .route("/teams/{teamId}", web::delete().to(api::delete_team))
            .route(
                "/teams/{teamId}/ownership",
                web::post().to(api::transfer_ownership),
            )
            .route("/teams/{teamId}/usage", web::get().to(api::team_usage))
            .route(
                "/teams/{teamId}/turn-settings",
                web::get().to(turn_settings::read_team),
            )
            .route(
                "/teams/{teamId}/turn-settings",
                web::patch().to(turn_settings::update_team),
            )
            .route("/teams/{teamId}/search", web::get().to(search::search))
            .route("/teams/{teamId}/ai-usage", web::get().to(ai_usage::summary))
            .route(
                "/teams/{teamId}/ai-usage/sessions",
                web::get().to(ai_usage::sessions),
            )
            .route("/teams/{teamId}/members", web::get().to(api::members))
            .route(
                "/teams/{teamId}/members/{userId}",
                web::patch().to(api::change_member),
            )
            .route(
                "/teams/{teamId}/members/{userId}",
                web::delete().to(api::remove_member),
            )
            .route("/teams/{teamId}/invites", web::post().to(api::invite))
            .route("/invites/accept", web::post().to(api::accept_invite))
            .route("/teams/{teamId}/machines", web::get().to(api::machines))
            .route("/teams/{teamId}/machines", web::post().to(api::enroll))
            .route(
                "/teams/{teamId}/sync/watermarks",
                web::get().to(sync_changes::watermarks),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sync/changes",
                web::get().to(sync_changes::changes),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}",
                web::patch().to(api::rename_machine),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}",
                web::delete().to(api::remove_machine),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/rpc",
                web::post().to(api::rpc),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/catalog",
                web::get().to(api::catalog),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/schedules",
                web::get().to(search::schedules),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sessions",
                web::get().to(api::sessions),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sessions/{sessionId}",
                web::get().to(api::snapshot),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/force-archive",
                web::post().to(api::force_archive_session),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/force-release-capacity",
                web::post().to(api::force_release_machine_capacity),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/events",
                web::get().to(api::events),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/sessions/{sessionId}/commands",
                web::get().to(api::commands),
            )
            .route(
                "/teams/{teamId}/machines/{machineId}/commands/{operationId}",
                web::get().to(api::command),
            )
            .route("/daemon/me", web::get().to(api::daemon_me))
            .route("/daemon/mcp", web::post().to(remote_mcp::call))
            .route(
                "/daemon/authorize-delegation",
                web::post().to(api::authorize_delegation),
            )
            .route("/daemon/catalog", web::post().to(api::sync_catalog))
            .route(
                "/daemon/terminals-changed",
                web::post().to(api::terminals_changed),
            )
            .route("/daemon/session-heads", web::post().to(history::sync_heads))
            .route(
                "/daemon/history/batch",
                web::post().to(history::sync_histories),
            )
            .route("/daemon/history", web::post().to(history::sync_history))
            .route("/daemon/schedules", web::post().to(search::sync_schedules))
            .route(
                "/daemon/schedule-report",
                web::post().to(remote_mcp::scheduled_reports::receive),
            )
            .route("/daemon/ws", web::get().to(websocket::daemon))
            .route("/client/ws", web::get().to(websocket::client))
            .route("/peers", web::post().to(peers::create))
            .route("/peers/local", web::post().to(peers::create_local))
            .route("/peers/{peerId}", web::delete().to(peers::close))
            .service(
                web::resource("/peers/{peerId}/offer")
                    .app_data(web::JsonConfig::default().limit(2 * 1024 * 1024))
                    .route(web::post().to(peers::offer)),
            )
            .service(
                web::resource("/peers/{peerId}/candidate")
                    .app_data(web::JsonConfig::default().limit(32 * 1024))
                    .route(web::post().to(peers::candidate)),
            )
            .route("/peers/{peerId}/start", web::post().to(peers::start)),
    );
}
async fn health() -> web::Json<HealthResponse> {
    web::Json(HealthResponse::ok(env!("CARGO_PKG_VERSION")))
}

#[cfg(test)]
mod integration_tests;
#[cfg(test)]
mod multiteam_tests;

#[cfg(test)]
mod ownership_tests;

#[cfg(test)]
mod realtime_tests;
