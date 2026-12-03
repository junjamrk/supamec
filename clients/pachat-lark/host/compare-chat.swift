import Foundation
import CoreGraphics
import ImageIO

// Arguments are original, before receipt, after receipt, reopened chat, then JSON output.
func load(_ path: String) throws -> CGImage {
  let url = URL(fileURLWithPath:path)
  guard let source = CGImageSourceCreateWithURL(url as CFURL,nil),
        let image = CGImageSourceCreateImageAtIndex(source,0,nil) else { throw CocoaError(.fileReadCorruptFile) }
  return image
}
func rgba(_ image: CGImage, _ points: CGRect) throws -> [UInt8] {
  let scale = CGFloat(image.width)/1280
  guard CGFloat(image.height) == 820*scale,
        let region = image.cropping(to:points.applying(CGAffineTransform(scaleX:scale,y:scale))) else {
    throw CocoaError(.fileReadCorruptFile)
  }
  var bytes = [UInt8](repeating:0,count:region.width*region.height*4)
  try bytes.withUnsafeMutableBytes { buffer in
    guard let ctx = CGContext(data:buffer.baseAddress,width:region.width,height:region.height,bitsPerComponent:8,
      bytesPerRow:region.width*4,space:CGColorSpace(name:CGColorSpace.sRGB)!,
      bitmapInfo:CGImageAlphaInfo.premultipliedLast.rawValue) else { throw CocoaError(.fileReadCorruptFile) }
    ctx.draw(region,in:CGRect(x:0,y:0,width:region.width,height:region.height))
  }
  return bytes
}
func difference(_ a: CGImage, _ b: CGImage, _ rect: CGRect) throws -> Int {
  guard a.width == b.width, a.height == b.height else { throw CocoaError(.fileReadCorruptFile) }
  let left = try rgba(a,rect), right = try rgba(b,rect)
  var changed = 0
  for i in stride(from:0,to:left.count,by:4) {
    if left[i] != right[i] || left[i+1] != right[i+1] || left[i+2] != right[i+2] || left[i+3] != right[i+3] { changed += 1 }
  }
  return changed
}
guard CommandLine.arguments.count == 6 else { exit(64) }
let frames = try CommandLine.arguments[1...4].map(load)
let all = CGRect(x:0,y:0,width:1280,height:820)
let result = [
  "upstreamIdentityRail":try difference(frames[0],frames[1],CGRect(x:0,y:36,width:84,height:784)),
  "upstreamChatHeaderAndTimeline":try difference(frames[0],frames[1],CGRect(x:364,y:0,width:916,height:650)),
  "upstreamComposer":try difference(frames[0],frames[1],CGRect(x:364,y:650,width:916,height:170)),
  "wholeWindowOnArrival":try difference(frames[1],frames[2],all),
  "wholeWindowOnRelaunch":try difference(frames[1],frames[3],all)
]
let report: [String:Any] = ["viewportPoints":[1280,820],"sizePixels":[frames[0].width,frames[0].height],"changedPixels":result]
try JSONSerialization.data(withJSONObject:report,options:[.prettyPrinted,.sortedKeys])
  .write(to:URL(fileURLWithPath:CommandLine.arguments[5]))
for (region,count) in result.sorted(by:{ $0.key < $1.key }) { print("\(region) \(count)") }
exit(result.values.allSatisfy { $0 == 0 } ? 0 : 1)
