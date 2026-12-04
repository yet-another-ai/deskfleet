use std::collections::HashSet;
use std::env;
use std::fmt::Write as _;
use std::fs;
use std::path::PathBuf;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use spki::{ObjectIdentifier, SubjectPublicKeyInfoRef};

// RFC 9881 identifies ML-DSA-65 SPKI keys by this OID with absent parameters.
const ML_DSA_65_OID: ObjectIdentifier = ObjectIdentifier::new_unwrap("2.16.840.1.101.3.4.3.18");
const ENV_VAR: &str = "DESKFLEET_WINDOWS_SERVICE_PUBLIC_KEYS";

fn main() {
    println!("cargo:rerun-if-env-changed={ENV_VAR}");
    let raw = env::var(ENV_VAR).unwrap_or_default();
    let keys = parse_public_keys(&raw).unwrap_or_else(|message| {
        panic!("invalid {ENV_VAR}: {message}");
    });
    let mut output = String::from("pub(crate) const TRUSTED_PUBLIC_KEYS: &[(&str, &[u8])] = &[\n");
    for (id, bytes) in keys {
        let _ = writeln!(output, "    ({id:?}, &{bytes:?}),");
    }
    output.push_str("];\n");
    let destination =
        PathBuf::from(env::var_os("OUT_DIR").expect("OUT_DIR must be set")).join("trusted_keys.rs");
    fs::write(destination, output).expect("write trusted_keys.rs");
}

fn parse_public_keys(raw: &str) -> Result<Vec<(String, Vec<u8>)>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(Vec::new());
    }
    let mut seen = HashSet::new();
    let mut keys = Vec::new();
    for entry in trimmed.split(',') {
        let entry = entry.trim();
        if entry.is_empty() {
            return Err("empty entry in key list".into());
        }
        let Some((id, encoded)) = entry.split_once(':') else {
            return Err("entry must have '<keyId>:<base64>' form".into());
        };
        let id = id.trim();
        let encoded = encoded.trim();
        if id.is_empty()
            || id.len() > 64
            || !id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-'))
        {
            return Err(format!("invalid key id '{id}'"));
        }
        if !seen.insert(id.to_owned()) {
            return Err(format!("duplicate key id '{id}'"));
        }
        let bytes = STANDARD
            .decode(encoded)
            .map_err(|error| format!("key '{id}': {error}"))?;
        let spki = SubjectPublicKeyInfoRef::try_from(bytes.as_slice())
            .map_err(|_| format!("key '{id}': expected a DER SubjectPublicKeyInfo"))?;
        if spki.algorithm.oid != ML_DSA_65_OID
            || spki.algorithm.parameters.is_some()
            || spki.subject_public_key.as_bytes().map(<[u8]>::len) != Some(1952)
        {
            return Err(format!("key '{id}': expected an ML-DSA-65 public key"));
        }
        keys.push((id.to_owned(), bytes));
    }
    Ok(keys)
}
