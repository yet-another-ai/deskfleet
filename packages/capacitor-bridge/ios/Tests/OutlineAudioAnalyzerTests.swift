import AVFAudio
import CoreAudioTypes
import XCTest
@testable import DeskFleetLocalFiles

final class OutlineAudioAnalyzerTests: XCTestCase {
    func testPartialStereoWritesMatchTheLatestFullWindow() throws {
        // Same vector as Android. Stop one frame short, wrap, then overwrite a whole window.
        let frames = 4096
        let bins = OutlineAudioSharedStore.spectrumBins
        let chunks = [1379, 2716, 3, 1207, 4173]
        var samples = [Float](repeating: 0, count: frames * 2)
        for i in 0..<chunks.reduce(0, +) {
            let amplitude = i % 503 < 240 ? 0.7 : 0.2
            let phase = 2 * Double.pi * Double(i) / Double(frames)
            samples.append(Float(amplitude * sin(37 * phase)))
            samples.append(Float(amplitude * sin(83 * phase)))
        }

        let streaming = OutlineAudioSpectrumAnalyzer()
        let contiguous = OutlineAudioSpectrumAnalyzer()
        var actual = [UInt8](repeating: 0, count: bins * 2)
        var expected = actual
        var end = frames // Leading zeros represent unwritten history.
        for count in chunks {
            try append(samples[end * 2..<(end + count) * 2], to: streaming)
            end += count
            try append(samples[(end - frames) * 2..<end * 2], to: contiguous)
            XCTAssertTrue(streaming.computeSpectrum(into: &actual))
            XCTAssertTrue(contiguous.computeSpectrum(into: &expected))
            XCTAssertEqual(actual, expected, "after \(end - frames) frames")
        }
        XCTAssertEqual((0..<bins).max { actual[$0] < actual[$1] }, 37)
        XCTAssertEqual((0..<bins).max { actual[bins + $0] < actual[bins + $1] }, 83)
    }

    private func append(_ samples: ArraySlice<Float>, to analyzer: OutlineAudioSpectrumAnalyzer) throws {
        let format = try XCTUnwrap(AVAudioFormat(
            commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 2, interleaved: true
        ))
        let frames = AVAudioFrameCount(samples.count / 2)
        let pcm = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames))
        pcm.frameLength = frames
        let destination = try XCTUnwrap(pcm.floatChannelData?[0])
        samples.withUnsafeBufferPointer { source in
            destination.update(from: source.baseAddress!, count: source.count)
        }
        let buffers = UnsafeMutableAudioBufferListPointer(pcm.mutableAudioBufferList)
        XCTAssertTrue(analyzer.appendPCM(buffers, format: format.streamDescription.pointee, frameCount: Int(frames)))
    }
}
