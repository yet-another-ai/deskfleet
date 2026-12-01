use std::ops::Range;

use crate::EncoderError;

#[derive(Default)]
pub(super) struct SequenceHeader {
    obu: Vec<u8>,
}

impl SequenceHeader {
    pub(super) fn read_configuration(&mut self, header: &[u8]) -> Result<(), EncoderError> {
        // An av1C record has four fixed bytes before its configOBUs. Its
        // marker bit distinguishes it from a raw sequence of sized OBUs.
        let obus = if header.first() == Some(&0x81) {
            header.get(4..).ok_or_else(invalid_obu)?
        } else {
            header
        };
        if let Some(sequence) = prefix(obus)?.1 {
            self.obu = obus[sequence].to_vec();
        }
        Ok(())
    }

    pub(super) fn sample(&mut self, bytes: &[u8], clean: bool) -> Result<Vec<u8>, EncoderError> {
        if bytes.is_empty() {
            return Err(EncoderError::Platform("empty MF AV1 sample".into()));
        }
        let (delimiter_len, sequence) = prefix(bytes)?;
        if let Some(range) = &sequence {
            self.obu = bytes[range.clone()].to_vec();
        }
        if !clean || sequence.as_ref().is_some_and(|s| s.start == delimiter_len) {
            return Ok(bytes.to_vec());
        }
        if self.obu.is_empty() {
            return Err(EncoderError::Platform(
                "MF AV1 clean point has no sequence header".into(),
            ));
        }
        // rtc-rtp marks a new coded sequence when its first payload OBU is
        // the sequence header. Keep the delimiter first in the MF sample.
        let original = sequence.unwrap_or(delimiter_len..delimiter_len);
        let mut sample = Vec::with_capacity(bytes.len() - original.len() + self.obu.len());
        sample.extend_from_slice(&bytes[..delimiter_len]);
        sample.extend_from_slice(&self.obu);
        sample.extend_from_slice(&bytes[delimiter_len..original.start]);
        sample.extend_from_slice(&bytes[original.end..]);
        Ok(sample)
    }
}

/// Find the optional leading temporal delimiter and the sequence header before
/// the first picture. The cached OBU includes its own size for reinsertion.
fn prefix(bytes: &[u8]) -> Result<(usize, Option<Range<usize>>), EncoderError> {
    let mut remaining = bytes;
    let mut delimiter_len = 0;
    while let Some(&header) = remaining.first() {
        let kind = (header >> 3) & 15;
        if matches!(kind, 3 | 6) {
            break;
        }
        if header & 0x83 != 2 {
            return Err(invalid_obu());
        }
        let header_len = 1 + usize::from(header & 4 != 0);
        let mut offset = header_len;
        let mut size = 0u64;
        for shift in (0..56).step_by(7) {
            let byte = *remaining.get(offset).ok_or_else(invalid_obu)?;
            offset += 1;
            size |= u64::from(byte & 127) << shift;
            if byte & 128 == 0 {
                break;
            }
            if shift == 49 {
                return Err(invalid_obu());
            }
        }
        let size = usize::try_from(size).map_err(|_| invalid_obu())?;
        let end = offset.checked_add(size).ok_or_else(invalid_obu)?;
        let (_, tail) = remaining.split_at_checked(end).ok_or_else(invalid_obu)?;
        if kind == 1 {
            let start = bytes.len() - remaining.len();
            return Ok((delimiter_len, Some(start..start + end)));
        }
        if kind == 2 && remaining.len() == bytes.len() {
            delimiter_len = end;
        }
        remaining = tail;
    }
    Ok((delimiter_len, None))
}

fn invalid_obu() -> EncoderError {
    EncoderError::Platform("invalid MF AV1 OBU header or size".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn configuration_record_supplies_only_the_sized_sequence_obu() {
        let record = [0x81, 0, 0x0c, 0, 0x0a, 0x81, 0, 0x18, 0x2a, 1, 0x80];
        let mut sequence = SequenceHeader::default();
        sequence.read_configuration(&record).unwrap();
        assert_eq!(
            sequence.sample(&[0x32, 1, 0x10], true).unwrap(),
            [0x0a, 0x81, 0, 0x18, 0x32, 1, 0x10]
        );
        assert!(sequence.read_configuration(&record[..7]).is_err());
    }

    #[test]
    fn clean_point_places_sequence_before_metadata_for_rtp() {
        let sample = [0x12, 0, 0x2a, 1, 4, 0x0a, 1, 0x18, 0x32, 1, 0x10];
        let mut sequence = SequenceHeader::default();
        assert_eq!(sequence.sample(&sample, false).unwrap(), sample);
        assert_eq!(
            sequence.sample(&sample, true).unwrap(),
            [0x12, 0, 0x0a, 1, 0x18, 0x2a, 1, 4, 0x32, 1, 0x10]
        );
    }
}
