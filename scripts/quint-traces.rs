//! Test-only ITF reader shared by the server and native peer tests.
use serde_json::Value;
use std::{env, fs, path::PathBuf};

fn decode(value: &mut Value) {
    match value {
        Value::Array(elements) => elements.iter_mut().for_each(decode),
        Value::Object(fields) => {
            fields.values_mut().for_each(decode);
            if let Some(n) = fields.remove("#bigint") {
                *value = n.as_str().unwrap().parse::<i64>().unwrap().into();
            } else if let Some(set) = fields.remove("#set") {
                *value = set;
            } else if let Some(map) = fields.remove("#map") {
                let pairs: Vec<(String, Value)> = serde_json::from_value(map).unwrap();
                *value = Value::Object(pairs.into_iter().collect());
            }
        }
        _ => {}
    }
}

pub async fn replay(model: &str, mut run: impl AsyncFnMut(&[Value])) {
    // Ordinary cargo test has no dependency on Quint or PostgreSQL.
    let Some(root) = env::var_os("DESKFLEET_QUINT_TRACES") else {
        return;
    };
    let dir = PathBuf::from(root).join(model);
    let mut files: Vec<_> = fs::read_dir(&dir)
        .unwrap()
        .map(|entry| entry.unwrap().file_name().into_string().unwrap())
        .collect();
    files.sort();
    assert!(!files.is_empty());
    for file in files {
        println!("Replaying {model}/{file}");
        let mut trace: Value = serde_json::from_slice(&fs::read(dir.join(&file)).unwrap()).unwrap();
        assert_eq!(trace["#meta"]["format"], "ITF");
        let states = trace["states"].as_array_mut().unwrap();
        // A terminal .fail() is a disabled transition with only ITF metadata.
        if !file.starts_with("sample_")
            && states
                .last()
                .is_some_and(|v| v.get("#meta").is_some() && v.as_object().unwrap().len() == 1)
        {
            states.pop();
        }
        assert!(states.len() >= 2);
        for (index, state) in states.iter_mut().enumerate() {
            assert_eq!(state["#meta"]["index"], index);
            decode(state);
            if let Some(record) = state.get_mut("r") {
                *state = record.take();
            }
            assert_eq!(state["op"].as_str().unwrap() == "init", index == 0);
        }
        run(states).await;
        // The driver compares this complete set of names against the manifest.
        println!("\nQuint {model} {file}");
    }
}
