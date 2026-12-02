//! Just enough of the ZIP format to take the files out of a Kennel release: stored or deflated
//! entries, found through the central directory, checked against their CRC. No ZIP64: a
//! release is a few MB.

use std::io::Read;

/// The contents of the entry whose file name, ignoring any folders and case, is `name`.
/// `Ok(None)` when the archive has no such file.
pub fn extract(zip: &[u8], name: &str) -> Result<Option<Vec<u8>>, String> {
    let u16_at = |i: usize| zip.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]]) as usize).ok_or("truncated zip");
    let u32_at = |i: usize| zip.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize).ok_or("truncated zip");

    // The end-of-directory record is the last 22 bytes, plus a comment of up to 64 KB.
    let last = zip.len().checked_sub(22).ok_or("not a zip file")?;
    let eocd = (last.saturating_sub(0xFFFF)..=last).rev().find(|&i| zip[i..].starts_with(b"PK\x05\x06")).ok_or("not a zip file")?;
    let count = u16_at(eocd + 10)?;
    let mut p = u32_at(eocd + 16)?;

    for _ in 0..count {
        if zip.get(p..p + 4) != Some(b"PK\x01\x02") {
            return Err("damaged zip directory".into());
        }
        let (method, crc, packed, size) = (u16_at(p + 10)?, u32_at(p + 16)?, u32_at(p + 20)?, u32_at(p + 24)?);
        let (name_len, extra_len, comment_len, local) = (u16_at(p + 28)?, u16_at(p + 30)?, u16_at(p + 32)?, u32_at(p + 42)?);
        let entry = String::from_utf8_lossy(zip.get(p + 46..p + 46 + name_len).ok_or("truncated zip")?).into_owned();
        p += 46 + name_len + extra_len + comment_len;
        if !entry.rsplit(['/', '\\']).next().unwrap_or("").eq_ignore_ascii_case(name) {
            continue;
        }

        if zip.get(local..local + 4) != Some(b"PK\x03\x04") {
            return Err("damaged zip entry".into());
        }
        let start = local + 30 + u16_at(local + 26)? + u16_at(local + 28)?;
        let data = zip.get(start..start + packed).ok_or("truncated zip")?;
        let out = match method {
            0 => data.to_vec(),
            8 => {
                let mut out = Vec::with_capacity(size);
                flate2::read::DeflateDecoder::new(data).read_to_end(&mut out).map_err(|e| format!("damaged zip entry: {e}"))?;
                out
            }
            m => return Err(format!("unsupported zip compression ({m})")),
        };
        let mut check = flate2::Crc::new();
        check.update(&out);
        if out.len() != size || check.sum() as usize != crc {
            return Err(format!("{entry} in the zip is damaged"));
        }
        return Ok(Some(out));
    }
    Ok(None)
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use std::io::Write;

    /// Builds a zip the way common tools do: (path, contents, deflate?).
    pub fn zip_of(entries: &[(&str, &[u8], bool)]) -> Vec<u8> {
        let (mut out, mut dir) = (Vec::new(), Vec::new());
        for &(name, data, deflate) in entries {
            let packed = if deflate {
                let mut e = flate2::write::DeflateEncoder::new(Vec::new(), flate2::Compression::default());
                e.write_all(data).unwrap();
                e.finish().unwrap()
            } else {
                data.to_vec()
            };
            let mut crc = flate2::Crc::new();
            crc.update(data);
            let method: u16 = if deflate { 8 } else { 0 };
            let offset = out.len() as u32;
            let common = |v: &mut Vec<u8>| {
                v.extend(method.to_le_bytes());
                v.extend([0u8; 4]); // time, date
                v.extend(crc.sum().to_le_bytes());
                v.extend((packed.len() as u32).to_le_bytes());
                v.extend((data.len() as u32).to_le_bytes());
                v.extend((name.len() as u16).to_le_bytes());
            };
            out.extend(b"PK\x03\x04\x14\x00\x00\x00");
            common(&mut out);
            out.extend(0u16.to_le_bytes()); // extra
            out.extend(name.as_bytes());
            out.extend(&packed);

            dir.extend(b"PK\x01\x02\x14\x00\x14\x00\x00\x00");
            common(&mut dir);
            dir.extend([0u8; 12]); // extra, comment, disk, attributes
            dir.extend(offset.to_le_bytes());
            dir.extend(name.as_bytes());
        }
        let at = out.len() as u32;
        out.extend(&dir);
        out.extend(b"PK\x05\x06\x00\x00\x00\x00");
        out.extend((entries.len() as u16).to_le_bytes());
        out.extend((entries.len() as u16).to_le_bytes());
        out.extend((dir.len() as u32).to_le_bytes());
        out.extend(at.to_le_bytes());
        out.extend(0u16.to_le_bytes());
        out
    }

    #[test]
    fn takes_files_out_of_a_zip() {
        let big = b"MZ".iter().chain(b"kennel ".repeat(5000).iter()).copied().collect::<Vec<u8>>();
        let zip = zip_of(&[("Kennel-v1/Kennel.exe", &big, true), ("kennel-runner.exe", b"MZrunner", false)]);
        assert_eq!(extract(&zip, "kennel.exe").unwrap().unwrap(), big, "matched by file name, any case, in a folder");
        assert_eq!(extract(&zip, "kennel-runner.exe").unwrap().unwrap(), b"MZrunner");
        assert_eq!(extract(&zip, "other.exe").unwrap(), None);

        let mut damaged = zip.clone();
        damaged[60] ^= 0xFF; // inside Kennel.exe's compressed data
        assert!(extract(&damaged, "Kennel.exe").is_err());
        assert!(extract(b"<html>not found</html>", "Kennel.exe").is_err());
    }
}
