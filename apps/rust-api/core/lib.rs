// Pure operations for the isolated API comparison. No host imports or I/O.
// The host writes inputs into a single, synchronously borrowed scratch area.
use std::cell::RefCell;
thread_local! { static INPUT: RefCell<Vec<u8>> = const { RefCell::new(Vec::new()) }; }

#[no_mangle]
pub fn reserve(n: usize) -> *mut u8 {
    INPUT.with(|buf| {
        let mut data = buf.borrow_mut();
        data.resize(n, 0);
        data.as_mut_ptr()
    })
}

#[no_mangle]
pub fn oauth_valid() -> bool {
    INPUT.with(|buf| {
        let data = buf.borrow();
        let Ok(s) = std::str::from_utf8(&data) else { return false };
        let mut mask = 0u32;
        for name in s.split(' ') {
            mask |= match name {
                "documents:read" => 1, "documents:write" => 2,
                "documents:edit" | "documents:trash" => 4,
                "mail:read" => 8, "mail:draft" => 16, "mail:send" => 32,
                "repository:read" => 64, "repository:write" => 128,
                "storage:read" => 256, "storage:write" => 512,
                _ => return false,
            };
        }
        mask & 1 != 0 && [(4,2),(16,8),(32,16),(128,64|256),(512,256)]
            .into_iter().all(|(flag, needs)| mask & flag == 0 || mask & needs == needs)
    })
}

#[no_mangle]
pub fn credential(reauth: bool, remaining: f64) -> u32 {
    if reauth || remaining <= 0.0 { 2 }
    else if remaining <= 604800000.0 { 1 } else { 0 }
}

#[no_mangle]
pub fn onedrive(status: u32) -> u32 {
    match status { 401 | 403 => 403, 404 => 404, 409 | 412 => 409, 429 => 429, _ => 502 }
}

#[no_mangle]
pub fn mybox(active: bool, member: bool, space: bool, unrestricted: bool,
    read: bool, create: bool, writable: bool, write: bool) -> bool {
    active && member && space && (unrestricted || (read && (!write || create))) && (!write || writable)
}

// Rules have already passed the same validation and NFC normalization as the JS matcher.
fn matches_rule(rule: &str, names: &[&str], folder: bool) -> bool {
    let key = rule.strip_suffix('/').unwrap_or(rule);
    let mut reachable = vec![false; names.len()+1];
    reachable[0] = true;
    if !key.contains('/') { reachable.fill(true); }
    for part in key.strip_prefix('/').unwrap_or(key).split('/') {
        if part == "**" {
            let Some(start) = reachable.iter().position(|&x| x) else { return false };
            reachable[start..].fill(true);
        } else {
            for i in (0..names.len()).rev() {
                let name = names[i];
                reachable[i+1] = reachable[i] && match part.split_once('*') {
                    Some((a,b)) => name.len() >= a.len()+b.len() && name.starts_with(a) && name.ends_with(b),
                    None => name == part,
                };
            }
            reachable[0] = false;
        }
    }
    reachable[..names.len()].contains(&true) ||
        (reachable[names.len()] && (!rule.ends_with('/') || folder))
}

#[no_mangle]
pub fn ignored(path_bytes: usize, folder: bool) -> bool {
    INPUT.with(|buf| {
        let data = buf.borrow();
        let (p, r) = data.split_at(path_bytes);
        let names: Vec<_> = std::str::from_utf8(p).unwrap().split('/').collect();
        names.iter().any(|s| s.starts_with('.')) ||
            std::str::from_utf8(r).unwrap().split_terminator('\n').any(|rule| matches_rule(rule, &names, folder))
    })
}

#[no_mangle]
pub fn attachment() -> u32 {
    INPUT.with(|buf| match &buf.borrow()[..] {
        b".png"|b".jpg"|b".jpeg" => 1,
        b".pdf"|b".docx"|b".pptx"|b".xlsx"|b".hwpx"|b".txt"|b".md"|b".csv"|
        b".tsv"|b".json"|b".xml"|b".log"|b".epub" => 2,
        _ => 0,
    })
}

#[no_mangle]
pub fn editable(pending: bool, nonce: bool, remaining: f64) -> bool {
    pending && nonce && remaining > 0.0
}

#[no_mangle]
pub fn grant(both: bool, same_id: bool, same_token: bool) -> bool {
    if both { same_id } else { same_token }
}

#[no_mangle]
pub fn passage(chapter: bool, previous_newline: bool) -> usize {
    INPUT.with(|buf| {
        let data = buf.borrow();
        let mut previous = previous_newline;
        let (mut paragraph, mut line, mut word) = (0,0,0);
        for (i,c) in std::str::from_utf8(&data).unwrap().chars().enumerate() {
            if c == '\n' {
                line = i+1;
                if chapter || previous { paragraph = line; }
            }
            if (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}' { word = i+1; }
            previous = c == '\n';
        }
        [paragraph,line,word].into_iter().find(|&n| n>=400).unwrap_or(800)
    })
}

// Bit positions follow the ordered scopes supplied by the tool registry.
#[no_mangle]
pub fn missing(required: u32, granted: u32) -> u32 {
    required & !granted
}
