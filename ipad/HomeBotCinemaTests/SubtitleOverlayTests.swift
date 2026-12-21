import UIKit
import XCTest
@testable import HomeBotCinema

final class SubtitleOverlayTests: XCTestCase {
    func testParsesSRTAndStripsFormattingTags() {
        let srt = """
        \u{FEFF}1
        00:00:01,500 --> 00:00:04,250
        <i>Hello</i>, world!
        {\\an8}Second line

        2
        00:00:05,000 --> 00:00:07,000
        Later cue
        """
        let cues = SubtitleCueParser.parse(srt)
        XCTAssertEqual(cues.count, 2)
        XCTAssertEqual(cues[0], SubtitleCue(start: 1.5, end: 4.25, text: "Hello, world!\nSecond line"))
        XCTAssertEqual(SubtitleCueParser.cue(at: 1.0, in: cues), nil)
        XCTAssertEqual(SubtitleCueParser.cue(at: 2.0, in: cues)?.text, "Hello, world!\nSecond line")
        XCTAssertEqual(SubtitleCueParser.cue(at: 4.25, in: cues), nil)
        XCTAssertEqual(SubtitleCueParser.cue(at: 6.5, in: cues)?.text, "Later cue")
    }

    func testParsesWebVTTHeadersAndShortTimestamps() {
        let vtt = """
        WEBVTT

        NOTE comment block

        01:02.000 --> 01:04.500 align:start
        <c.yellow>Short form</c>
        """
        let cues = SubtitleCueParser.parse(vtt)
        XCTAssertEqual(cues.count, 1)
        XCTAssertEqual(cues[0].start, 62.0, accuracy: 0.001)
        XCTAssertEqual(cues[0].end, 64.5, accuracy: 0.001)
        XCTAssertEqual(cues[0].text, "Short form")
    }

    func testParsesMPVStylePropertiesAndColors() {
        var style = SubtitleStyle()
        style.apply(property: "sub-scale", value: 1.25)
        style.apply(property: "sub-pos", value: 85)
        style.apply(property: "sub-delay", value: -1.5)
        style.apply(property: "sub-color", value: "#FFFF00")
        style.apply(property: "sub-back-color", value: "#80000000")
        XCTAssertEqual(style.scale, 1.25, accuracy: 0.001)
        XCTAssertEqual(style.posPercent, 85, accuracy: 0.001)
        XCTAssertEqual(style.delaySeconds, -1.5, accuracy: 0.001)
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        style.textColor.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertEqual(r, 1.0, accuracy: 0.01)
        XCTAssertEqual(g, 1.0, accuracy: 0.01)
        XCTAssertEqual(b, 0.0, accuracy: 0.01)
        style.backColor.getRed(&r, green: &g, blue: &b, alpha: &a)
        XCTAssertEqual(a, 128.0 / 255.0, accuracy: 0.02)
    }
}
