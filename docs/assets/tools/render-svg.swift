// Rasterises an SVG to PNG with AppKit (no external renderer is installed).
//
//   swift render-svg.swift <in.svg> <out.png> <width> [<height>] [--scale N]
//
// The height defaults to the SVG's aspect ratio. Used for the social preview
// (1280 x 640) and to check the branding assets at their display sizes. Text
// uses the system font stack declared in the SVG, as GitHub does when it
// serves the SVG through an <img>.
import AppKit

var args = Array(CommandLine.arguments.dropFirst())
let input = args.removeFirst(), output = args.removeFirst()
let width = CGFloat(Double(args.removeFirst())!)
var height: CGFloat? = nil
var scale: CGFloat = 1
while !args.isEmpty {
  let a = args.removeFirst()
  if a == "--scale" { scale = CGFloat(Double(args.removeFirst())!) } else { height = CGFloat(Double(a)!) }
}
guard let svg = NSImage(contentsOfFile: input) else { fatalError("cannot read \(input)") }
let h = height ?? (width * svg.size.height / svg.size.width).rounded()
let pw = Int(width * scale), ph = Int(h * scale)
let rep = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: pw, pixelsHigh: ph, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)!
NSGraphicsContext.saveGraphicsState()
let ctx = NSGraphicsContext(bitmapImageRep: rep)!
NSGraphicsContext.current = ctx
ctx.imageInterpolation = .high
svg.draw(in: NSRect(x: 0, y: 0, width: pw, height: ph), from: .zero, operation: .copy, fraction: 1)
NSGraphicsContext.restoreGraphicsState()
try rep.representation(using: .png, properties: [:])!.write(to: URL(fileURLWithPath: output))
print("\(output): \(pw)x\(ph)")
