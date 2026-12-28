//! Server-sent events as bytes, made once for every stream that sends them.
//!
//! A gzipped stream is one gzip member: a header, then for each event a run of deflate blocks
//! that ends on a byte boundary and refers to nothing before it, so that a stream can begin at
//! any event and all of them share the same bytes.

use std::{io::Write, sync::LazyLock};

use axum::body::Bytes;
use crc32fast::Hasher;
use flate2::{Compression, write::DeflateEncoder};

/// Deflate, no name, no time, unknown system.
pub const GZIP_HEADER: &[u8] = &[0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 0xff];
/// The empty deflate block that marks the end.
const LAST_BLOCK: [u8; 2] = [3, 0];

pub static KEEPALIVE: LazyLock<Frame> = LazyLock::new(|| Frame::new(": keepalive\n\n".into()));

#[derive(Clone)]
pub struct Frame {
    pub plain: Bytes,
    pub deflated: Bytes,
    checksum: Hasher,
}

impl Frame {
    pub fn event(name: &str, json: &str) -> Self {
        Self::new(format!("event: {name}\ndata: {json}\n\n"))
    }

    fn new(text: String) -> Self {
        let mut deflated = DeflateEncoder::new(vec![], Compression::default());
        let mut checksum = Hasher::new();
        checksum.update(text.as_bytes());
        deflated
            .write_all(text.as_bytes())
            .and_then(|()| deflated.flush())
            .expect("a Vec takes every write");
        Self {
            deflated: Bytes::copy_from_slice(deflated.get_ref()),
            plain: text.into(),
            checksum,
        }
    }
}

/// What the end of a gzipped stream states about all that was sent in it.
#[derive(Default)]
pub struct Trailer {
    checksum: Hasher,
    length: u32,
}

impl Trailer {
    pub fn add(&mut self, frame: &Frame) {
        self.checksum.combine(&frame.checksum);
        self.length = self.length.wrapping_add(frame.plain.len() as u32);
    }

    pub fn finish(self) -> Bytes {
        let mut end = LAST_BLOCK.to_vec();
        end.extend(self.checksum.finalize().to_le_bytes());
        end.extend(self.length.to_le_bytes());
        end.into()
    }
}

#[cfg(test)]
mod tests {
    use std::io::Read;

    use flate2::{Decompress, FlushDecompress, read::GzDecoder};

    use super::*;

    #[test]
    fn a_stream_can_begin_at_any_event_and_shows_each_at_once() {
        let frames: Vec<Frame> = (0..5)
            .map(|n| Frame::event("peers", &format!("[{}]", "\"same text\",".repeat(n * 500))))
            .chain([KEEPALIVE.clone()])
            .collect();
        for from in 0..frames.len() {
            let mut whole = GZIP_HEADER.to_vec();
            let mut trailer = Trailer::default();
            let mut inflate = Decompress::new(false);
            let mut plain: Vec<u8> = vec![];
            for frame in &frames[from..] {
                let mut shown = Vec::with_capacity(frame.plain.len() + 1);
                inflate
                    .decompress_vec(&frame.deflated, &mut shown, FlushDecompress::Sync)
                    .unwrap();
                assert_eq!(shown, frame.plain);
                plain.extend(&frame.plain);
                whole.extend(&frame.deflated);
                trailer.add(frame);
            }
            whole.extend(trailer.finish());
            let mut read = vec![];
            GzDecoder::new(&whole[..]).read_to_end(&mut read).unwrap();
            assert_eq!(read, plain);
        }
    }
}
