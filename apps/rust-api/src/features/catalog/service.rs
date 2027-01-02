use crate::*;
use cloud_auth::bad;
pub(super) fn text(v: &Value) -> Result<&str> {
    v.as_str()
        .filter(|s| {
            !s.trim().is_empty()
                && s.encode_utf16().count() <= 80
                && !s.chars().any(char::is_control)
        })
        .map(str::trim)
        .ok_or_else(bad)
}

pub(super) fn norm(v: &[f64]) -> f64 {
    v.iter().map(|x| x * x).sum::<f64>().sqrt()
}
pub(super) fn centroid(v: &Value) -> Vec<f64> {
    let rows: Vec<Vec<f64>> = serde_json::from_value(v.clone()).unwrap_or_default();
    let mut sum = vec![0.0; rows.first().map_or(0, Vec::len)];
    for values in rows {
        let n = norm(&values);
        if n.is_finite() && n > 0.0 && sum.len() == values.len() {
            for (s, x) in sum.iter_mut().zip(values) {
                *s += x / n
            }
        }
    }
    let n = norm(&sum);
    if n > 0.0 {
        sum.iter_mut().for_each(|s| *s /= n);
        sum
    } else {
        vec![]
    }
}
