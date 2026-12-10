pub(crate) mod registry_key;
#[cfg(windows)]
pub(crate) mod registry_key_client;
#[cfg(windows)]
pub(crate) mod broker_operations;
#[cfg(windows)]
pub(crate) mod windows_pipe_security;

#[cfg(any(windows, test))]
pub(crate) mod replay_keys;
