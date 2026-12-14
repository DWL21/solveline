use serde_json::Value;

pub fn validate(schema: &Value, text: &str) -> Result<(), String> {
    let value = serde_json::from_str(text).map_err(|e| format!("invalid JSON: {e}"))?;
    check(schema, &value, "$")
}

fn matches_type(name: &str, v: &Value) -> bool {
    match name {
        "null" => v.is_null(),
        "boolean" => v.is_boolean(),
        "string" => v.is_string(),
        "number" => v.is_number(),
        "integer" => v.as_f64().is_some_and(|n| n.fract() == 0.0),
        "array" => v.is_array(),
        "object" => v.is_object(),
        _ => false,
    }
}

fn check(s: &Value, v: &Value, path: &str) -> Result<(), String> {
    if s == true {
        return Ok(());
    }
    if !s.is_object() {
        return Err(format!("{path}: disallowed by schema"));
    }
    if let Some(t) = s.get("type") {
        let valid = match t {
            Value::String(name) => matches_type(name, v),
            Value::Array(types) => types
                .iter()
                .filter_map(Value::as_str)
                .any(|name| matches_type(name, v)),
            _ => false,
        };
        if !valid {
            return Err(format!("{path}: expected {t}"));
        }
    }
    if let Some(choices) = s.get("enum")
        && !choices.as_array().is_some_and(|a| a.contains(v))
    {
        return Err(format!("{path}: value outside enum"));
    }
    if let (Some(items), Some(values)) = (s.get("items"), v.as_array()) {
        for (i, item) in values.iter().enumerate() {
            check(items, item, &format!("{path}[{i}]"))?;
        }
    }
    if let Some(obj) = v.as_object() {
        if let Some(required) = s["required"].as_array() {
            for key in required.iter().filter_map(Value::as_str) {
                if !obj.contains_key(key) {
                    return Err(format!("{path}: missing {key}"));
                }
            }
        }
        for (key, value) in obj {
            if let Some(sub) = s["properties"]
                .get(key)
                .or_else(|| s.get("additionalProperties"))
            {
                check(sub, value, &format!("{path}.{key}"))?;
            }
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn nested_results() {
        let s = json!({"type":"object","properties":{
            "result":{"type":"array","items":{"enum":["ok","fail"]}},
            "count":{"type":["null","integer"]}},
            "required":["result"],"additionalProperties":false});
        for text in [
            r#"{"result":["ok","fail"],"count":2}"#,
            r#"{"result":[],"count":null}"#,
        ] {
            validate(&s, text).unwrap();
        }
        for text in [
            "{}",
            "null",
            "invalid",
            r#"{"result":true}"#,
            r#"{"result":["no"]}"#,
            r#"{"result":[],"count":0.2}"#,
            r#"{"result":[],"extra":2}"#,
        ] {
            assert!(validate(&s, text).is_err(), "{text}");
        }
    }
}
