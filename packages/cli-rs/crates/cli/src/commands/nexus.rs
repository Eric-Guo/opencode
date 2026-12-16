use opencode_api::client::Client;
use opencode_api::generated::{
    ExperimentalNexusCatalogInput, ExperimentalNexusManageInput, ExperimentalNexusManageInputPayload,
    ExperimentalNexusPairInput,
};
use opencode_util::path::Flavor;
use opencode_util::{bail, error};

use super::Context;
use super::client::{block_on, connect, pretty};
use crate::args::NexusCommand;
use crate::output::print;

pub fn run(context: &Context, command: &NexusCommand) -> error::Result<()> {
    if matches!(command, NexusCommand::Delegate) {
        crate::telemetry::flush();
        return Err(opencode_service::delegate::forward().into());
    }
    if matches!(command, NexusCommand::UnexpectedArguments) {
        bail!("Unexpected positional arguments.");
    }
    block_on(async {
        let server = connect(context).await?;
        let client = &server.client;
        // Preserve the server's field order and extension fields in the JSON printed by the CLI.
        let call = match command {
            NexusCommand::Status => Client::experimental_nexus_status_call()?,
            NexusCommand::Account => Client::experimental_nexus_account_call()?,
            NexusCommand::Runners => Client::experimental_nexus_runners_call()?,
            NexusCommand::Extensions => Client::experimental_nexus_extensions_call()?,
            NexusCommand::Catalog { kind, after } => {
                Client::experimental_nexus_catalog_call(&ExperimentalNexusCatalogInput {
                    kind: kind.clone(),
                    after: after.clone(),
                })?
            }
            NexusCommand::Settings => Client::experimental_nexus_manage_call(&ExperimentalNexusManageInput {
                x_nexus_origin: None,
                x_nexus_member_token: None,
                payload: ExperimentalNexusManageInputPayload::SettingsRead(Default::default()),
            })?,
            NexusCommand::Disconnect => Client::experimental_nexus_disconnect_call()?,
            NexusCommand::Pair { url, model, workspace, directory } => {
                let (Some(origin), Some(model)) = (url, model) else {
                    bail!("Pairing requires --url and --model.");
                };
                let status = client
                    .experimental_nexus_pair(&ExperimentalNexusPairInput {
                        origin: origin.clone(),
                        model: model.clone(),
                        workspace: workspace.clone(),
                        directory: Flavor::NATIVE.resolve(&[
                            &std::env::current_dir()?.to_string_lossy(),
                            directory.as_deref().unwrap_or("."),
                        ]),
                    })
                    .await?;
                if let Some(pairing) = status.pairing {
                    print(&format!("{}\n{}\n", pairing.url, pairing.code))?;
                }
                return Ok(());
            }
            NexusCommand::Login => return print(&format!("{}\n", client.experimental_nexus_login().await?.url)),
            NexusCommand::Logout => return Ok(client.experimental_nexus_logout().await?),
            NexusCommand::UnexpectedArguments | NexusCommand::Delegate => unreachable!(),
        };
        print(&pretty(&client.json(call).await?)?)
    })?
}
