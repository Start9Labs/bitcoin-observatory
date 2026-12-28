//! Public mode's limits on what one visitor may ask of the server.

use std::{
    collections::HashMap,
    net::{IpAddr, Ipv6Addr},
    sync::Mutex,
    time::{Duration, Instant},
};

/// What a lookup costs: 30 a minute.
pub const LOOKUP: Duration = Duration::from_secs(2);
/// An address can take Fulcrum seconds: 6 a minute.
pub const ADDRESS_LOOKUP: Duration = Duration::from_secs(10);
/// What a visitor may spend at once.
const BURST: Duration = Duration::from_secs(30);
const STREAMS_EACH: usize = 4;
const STREAMS: usize = 2000;
const VISITORS: usize = 50_000;
const SWEEP: Duration = Duration::from_secs(60);
const SWEEP_WHEN_FULL: Duration = Duration::from_secs(1);

#[derive(Clone, Copy)]
struct Visitor {
    /// When everything spent so far will have been earned back.
    restored: Instant,
    streams: usize,
}

struct Table {
    visitors: HashMap<IpAddr, Visitor>,
    streams: usize,
    swept: Instant,
}

pub struct Limits(Mutex<Table>);

impl Default for Limits {
    fn default() -> Self {
        Self(Mutex::new(Table {
            visitors: HashMap::new(),
            streams: 0,
            swept: Instant::now(),
        }))
    }
}

impl Limits {
    /// How long to wait, where the visitor cannot afford `cost` yet.
    pub fn spend(&self, visitor: IpAddr, cost: Duration) -> Result<(), Duration> {
        self.spend_at(visitor, cost, Instant::now())
    }

    fn spend_at(&self, visitor: IpAddr, cost: Duration, now: Instant) -> Result<(), Duration> {
        if cost.is_zero() {
            return Ok(());
        }
        let mut table = self.0.lock().unwrap();
        let entry = table.visitor(visitor, now).ok_or(SWEEP)?;
        let restored = entry.restored.max(now) + cost;
        if restored > now + BURST {
            return Err(restored - (now + BURST));
        }
        entry.restored = restored;
        Ok(())
    }

    /// Whether the visitor may have another stream; `close_stream` gives it back.
    pub fn open_stream(&self, visitor: IpAddr) -> bool {
        let mut table = self.0.lock().unwrap();
        if table.streams >= STREAMS {
            return false;
        }
        match table.visitor(visitor, Instant::now()) {
            Some(entry) if entry.streams < STREAMS_EACH => entry.streams += 1,
            _ => return false,
        }
        table.streams += 1;
        true
    }

    pub fn close_stream(&self, visitor: IpAddr) {
        let mut table = self.0.lock().unwrap();
        table.streams -= 1;
        if let Some(entry) = table.visitors.get_mut(&key(visitor)) {
            entry.streams -= 1;
        }
    }
}

impl Table {
    /// Refuses newcomers at capacity; a request cannot force an immediate sweep.
    fn visitor(&mut self, visitor: IpAddr, now: Instant) -> Option<&mut Visitor> {
        let interval = if self.visitors.len() >= VISITORS {
            SWEEP_WHEN_FULL
        } else {
            SWEEP
        };
        if now.saturating_duration_since(self.swept) >= interval {
            self.swept = now;
            self.visitors
                .retain(|_, entry| entry.streams > 0 || entry.restored > now);
        }
        let visitor = key(visitor);
        if self.visitors.len() >= VISITORS && !self.visitors.contains_key(&visitor) {
            return None;
        }
        Some(self.visitors.entry(visitor).or_insert(Visitor {
            restored: now,
            streams: 0,
        }))
    }
}

/// One visitor commonly has a whole IPv6 /64.
fn key(address: IpAddr) -> IpAddr {
    match address.to_canonical() {
        IpAddr::V6(ip) => Ipv6Addr::from_bits(ip.to_bits() & !u128::from(u64::MAX)).into(),
        v4 => v4,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ip(text: &str) -> IpAddr {
        text.parse().unwrap()
    }

    #[test]
    fn lookups_are_a_burst_and_then_a_rate() {
        let (limits, start) = (Limits::default(), Instant::now());
        let at = |seconds| start + Duration::from_secs(seconds);
        let ann = ip("198.51.100.1");
        for _ in 0..15 {
            assert_eq!(limits.spend_at(ann, LOOKUP, start), Ok(()));
        }
        assert_eq!(limits.spend_at(ann, LOOKUP, start), Err(LOOKUP));
        assert_eq!(limits.spend_at(ann, Duration::ZERO, start), Ok(()));
        assert_eq!(limits.spend_at(ip("198.51.100.2"), LOOKUP, start), Ok(()));
        assert_eq!(
            limits.spend_at(ann, ADDRESS_LOOKUP, at(2)),
            Err(Duration::from_secs(8))
        );
        assert_eq!(limits.spend_at(ann, LOOKUP, at(2)), Ok(()));
        assert_eq!(limits.spend_at(ann, LOOKUP, at(2)), Err(LOOKUP));
        let allowed = (2..122).filter(|s| limits.spend_at(ann, ADDRESS_LOOKUP, at(*s)).is_ok());
        assert_eq!(allowed.count(), 11);
    }

    #[test]
    fn a_visitor_is_an_address_or_a_v6_network() {
        let (limits, now) = (Limits::default(), Instant::now());
        let drained = |address: &str| limits.spend_at(ip(address), BURST, now).is_ok();
        assert!(drained("2001:db8:1:2::1"));
        assert!(!drained("2001:db8:1:2:ffff::9"));
        assert!(drained("2001:db8:1:3::1"));
        assert!(drained("::ffff:203.0.113.5"));
        assert!(!drained("203.0.113.5"));
    }

    #[test]
    fn streams_are_counted_out_and_back() {
        let limits = Limits::default();
        let ann = ip("198.51.100.1");
        for _ in 0..STREAMS_EACH {
            assert!(limits.open_stream(ann));
        }
        assert!(!limits.open_stream(ann));
        limits.close_stream(ann);
        assert!(limits.open_stream(ann));
        for n in 0..(STREAMS - STREAMS_EACH) as u32 {
            assert!(limits.open_stream(std::net::Ipv4Addr::from(n).into()));
        }
        assert!(!limits.open_stream(ip("198.51.100.2")));
    }

    #[test]
    fn idle_visitors_are_forgotten_and_the_rest_are_bounded() {
        let limits = Limits::default();
        let start = limits.0.lock().unwrap().swept;
        let visitor = |n: usize| IpAddr::from(std::net::Ipv4Addr::from(n as u32));
        let count = || limits.0.lock().unwrap().visitors.len();
        for n in 0..VISITORS {
            assert!(limits.spend_at(visitor(n), LOOKUP, start).is_ok());
        }
        let soon = start + SWEEP_WHEN_FULL / 2;
        assert!(limits.spend_at(visitor(VISITORS), LOOKUP, soon).is_err());
        assert!(limits.spend_at(visitor(0), LOOKUP, soon).is_ok());
        assert_eq!(count(), VISITORS);
        assert_eq!(limits.0.lock().unwrap().swept, start);
        assert!(limits.open_stream(visitor(1)));
        let later = start + SWEEP * 2;
        assert!(limits.spend_at(visitor(VISITORS), LOOKUP, later).is_ok());
        assert_eq!(count(), 2);
    }
}
