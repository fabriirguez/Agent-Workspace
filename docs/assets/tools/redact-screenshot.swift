// Redacts and prepares product screenshots for the documentation gallery.
//
// Finds text with the macOS Vision framework, paints each match with the
// surrounding background colour and writes a neutral replacement in a matching
// font, then optionally crops and downscales. Nothing is installed: it runs
// with the Swift toolchain of Xcode Command Line Tools.
//
//   swift redact-screenshot.swift <in.png> <out.png> [--crop x,y,w,h]
//        [--width N] [--mono] [--list] [--replace "needle=replacement[|mono|sans][|line:text]"]...
//
// Coordinates are pixels of the input image, origin top-left. Replacements
// apply to exact substrings of recognised lines, longest needle first; a
// "|mono" or "|sans" suffix picks the font family per replacement (default:
// --mono or sans), and "|line:text" applies it only inside recognised lines
// that contain that text. The weight is read from the ink density of the original
// text, and the size from its glyph box, never wider than the original.
// --list prints the recognised lines, to choose needles. Private originals
// are never committed; only the redacted output is versioned.
import AppKit
import Vision

struct Options {
  var input = ""
  var output = ""
  var crop: CGRect? = nil
  var width: CGFloat? = nil
  var mono = false
  var list = false
  var replacements: [(String, String, Bool?, String?)] = []
}

func parse() -> Options {
  var o = Options()
  var args = Array(CommandLine.arguments.dropFirst())
  o.input = args.removeFirst()
  o.output = args.removeFirst()
  while !args.isEmpty {
    let flag = args.removeFirst()
    switch flag {
    case "--crop":
      let p = args.removeFirst().split(separator: ",").map { CGFloat(Double($0)!) }
      o.crop = CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
    case "--width": o.width = CGFloat(Double(args.removeFirst())!)
    case "--mono": o.mono = true
    case "--list": o.list = true
    case "--replace":
      var parts = args.removeFirst().split(separator: "|", omittingEmptySubsequences: false).map(String.init)
      let pair = parts.removeFirst()
      var family: Bool? = nil
      var only: String? = nil
      for p in parts { if p == "mono" { family = true } else if p == "sans" { family = false } else if p.hasPrefix("line:") { only = String(p.dropFirst(5)) } }
      guard let eq = pair.firstIndex(of: "=") else { fatalError("bad --replace") }
      o.replacements.append((String(pair[..<eq]), String(pair[pair.index(after: eq)...]), family, only))
    default: fatalError("unknown flag \(flag)")
    }
  }
  o.replacements.sort { $0.0.count > $1.0.count }
  return o
}

let opt = parse()
guard let source = NSImage(contentsOfFile: opt.input), let cg = source.cgImage(forProposedRect: nil, context: nil, hints: nil) else { fatalError("cannot read \(opt.input)") }
let W = CGFloat(cg.width), H = CGFloat(cg.height)

// Pixel access for background sampling.
let ctxData = CGContext(data: nil, width: cg.width, height: cg.height, bitsPerComponent: 8, bytesPerRow: cg.width * 4, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
ctxData.draw(cg, in: CGRect(x: 0, y: 0, width: W, height: H))
let px = ctxData.data!.assumingMemoryBound(to: UInt8.self)
func color(atX x: Int, y: Int) -> NSColor {  // y in top-left pixel coordinates
  let cx = max(0, min(cg.width - 1, x)), cy = max(0, min(cg.height - 1, y))  // bitmap rows start at the top
  let i = (cy * cg.width + cx) * 4
  return NSColor(red: CGFloat(px[i]) / 255, green: CGFloat(px[i + 1]) / 255, blue: CGFloat(px[i + 2]) / 255, alpha: 1)
}

// Recognise text.
let request = VNRecognizeTextRequest()
request.recognitionLevel = .accurate
request.usesLanguageCorrection = false
try VNImageRequestHandler(cgImage: cg, options: [:]).perform([request])
let observations = request.results ?? []

struct Patch { var rect: CGRect; var text: String; var fill: NSColor; var fg: NSColor; var mono: Bool; var bold: Bool }
var patches: [Patch] = []
for obs in observations {
  guard let cand = obs.topCandidates(1).first else { continue }
  var s = cand.string
  if opt.list { print("line: \(s)") }
  var covered: [Range<String.Index>] = []
  for (needle, repl, family, only) in opt.replacements {
    if let only, !s.contains(only) { continue }
    var search = s.startIndex
    while let r = s.range(of: needle, range: search..<s.endIndex) {
      search = r.upperBound
      if covered.contains(where: { $0.overlaps(r) }) { continue }
      guard let box = try? cand.boundingBox(for: r) else { continue }
      covered.append(r)
      let b = box.boundingBox  // normalised, origin bottom-left
      let rect = CGRect(x: b.minX * W, y: (1 - b.maxY) * H, width: b.width * W, height: b.height * H)
      // Background: sample just outside the left edge; text colour: darkest/lightest pixel inside.
      let bg = color(atX: Int(rect.minX) - 6, y: Int(rect.midY))
      var fg = bg
      var best: CGFloat = -1
      var ink = 0, total = 0
      for yy in stride(from: Int(rect.minY), to: Int(rect.maxY), by: 1) {
        for xx in stride(from: Int(rect.minX), to: Int(rect.maxX), by: 1) {
          let c = color(atX: xx, y: yy)
          let d = abs(c.brightnessComponent - bg.brightnessComponent)
          total += 1
          if d > 0.35 { ink += 1 }
          if d > best { best = d; fg = c }
        }
      }
      let density = total > 0 ? Double(ink) / Double(total) : 0
      patches.append(Patch(rect: rect, text: repl, fill: bg, fg: fg, mono: family ?? opt.mono, bold: density > 0.3))
      if opt.list { print("  match \"\(needle)\" density \(String(format: "%.2f", density)) box \(Int(rect.width))x\(Int(rect.height))") }
    }
  }
  _ = s
  s = ""
}

// Draw.
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: cg.width, pixelsHigh: cg.height, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
let gctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = gctx
gctx.cgContext.draw(cg, in: CGRect(x: 0, y: 0, width: W, height: H))
for p in patches {
  // Flip to bottom-left origin for AppKit drawing.
  let r = CGRect(x: p.rect.minX - 2, y: H - p.rect.maxY - 2, width: p.rect.width + 4, height: p.rect.height + 4)
  p.fill.setFill()
  r.fill()
  // Font size from the glyph box (its height is roughly the cap height), never
  // wider than the original text so neighbours are never covered.
  let weight: NSFont.Weight = p.bold ? .bold : .regular
  let make = { (size: CGFloat) -> NSFont in p.mono ? NSFont.monospacedSystemFont(ofSize: size, weight: weight) : NSFont.systemFont(ofSize: size, weight: weight) }
  // Monospaced glyphs are wider and taller than the panel's code font at the
  // same nominal size, so they start smaller.
  let base = p.rect.height / (p.mono ? 0.9 : 0.72)
  var size = base
  var font = make(size)
  var attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: p.fg]
  var measured = (p.text as NSString).size(withAttributes: attrs)
  if measured.width > p.rect.width {
    size = base * p.rect.width / measured.width
    font = make(size)
    attrs[.font] = font
    measured = (p.text as NSString).size(withAttributes: attrs)
  }
  // Baseline: align cap tops with the original box top.
  let y = (H - p.rect.minY) - font.capHeight - (measured.height - font.ascender)
  (p.text as NSString).draw(at: NSPoint(x: p.rect.minX, y: y - font.descender * 0), withAttributes: attrs)
}
NSGraphicsContext.restoreGraphicsState()

var image = NSImage(size: NSSize(width: W, height: H))
image.addRepresentation(rep)

// Crop and scale.
var outW = W, outH = H
var srcRect = CGRect(x: 0, y: 0, width: W, height: H)
if let c = opt.crop { srcRect = CGRect(x: c.minX, y: H - c.maxY, width: c.width, height: c.height); outW = c.width; outH = c.height }
if let w = opt.width, w < outW { outH = (outH * w / outW).rounded(); outW = w }
let outRep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(outW), pixelsHigh: Int(outH), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
let octx = NSGraphicsContext(bitmapImageRep: outRep)!
NSGraphicsContext.current = octx
octx.imageInterpolation = .high
image.draw(in: NSRect(x: 0, y: 0, width: outW, height: outH), from: srcRect, operation: .copy, fraction: 1)
NSGraphicsContext.restoreGraphicsState()
let png = outRep.representation(using: .png, properties: [:])!
try png.write(to: URL(fileURLWithPath: opt.output))
print("\(opt.output): \(Int(outW))x\(Int(outH)) · \(patches.count) replacement(s)")
