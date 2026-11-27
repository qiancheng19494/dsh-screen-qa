// dsh-screen-qa OCR helper.
//
// Recognizes text in an image with Apple's Vision framework and prints the
// lines top-to-bottom, left-to-right, one line per stdout line. Uses the
// on-device recognizer only (no network, no third-party packages).
//
// Usage: screen-qa-ocr <image-path>
import AppKit
import Foundation
import Vision

func fail(_ message: String, code: Int32) -> Never {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
    exit(code)
}

let arguments = CommandLine.arguments
guard arguments.count >= 2 else {
    fail("usage: screen-qa-ocr <image-path>", code: 2)
}

let imageURL = URL(fileURLWithPath: arguments[1])
guard FileManager.default.fileExists(atPath: imageURL.path) else {
    fail("image not found: \(imageURL.path)", code: 3)
}
guard let image = NSImage(contentsOf: imageURL),
      let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
    fail("cannot decode image: \(imageURL.path)", code: 3)
}

let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
request.recognitionLanguages = ["zh-Hans", "zh-Hant", "en-US"]

let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
do {
    try handler.perform([request])
} catch {
    fail("vision request failed: \(error.localizedDescription)", code: 1)
}

struct Line {
    let top: CGFloat
    let left: CGFloat
    let text: String
}

var lines: [Line] = []
for observation in request.results ?? [] {
    guard let candidate = observation.topCandidates(1).first else { continue }
    let box = observation.boundingBox  // origin bottom-left, normalized
    lines.append(Line(top: 1.0 - box.maxY, left: box.minX, text: candidate.string))
}

// Vision returns observations in arbitrary order; restore reading order.
lines.sort { lhs, rhs in
    if abs(lhs.top - rhs.top) > 0.01 { return lhs.top < rhs.top }
    return lhs.left < rhs.left
}

let text = lines.map(\.text).joined(separator: "\n")
print(text)
