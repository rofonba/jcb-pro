// Genera el icono de la app y la pantalla de arranque de iOS a partir del logo oficial.
//   swift scripts/ios-assets.swift
// Fondo BLANCO (el logo lleva una llama negra detrás: sobre oscuro se pierde), logo centrado,
// PNG SIN canal alfa (lo exige App Store para el icono).
import Foundation
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

let root = FileManager.default.currentDirectoryPath
let logoURL = URL(fileURLWithPath: root + "/public/logo-falla.png")
guard let src = CGImageSourceCreateWithURL(logoURL as CFURL, nil), let logo = CGImageSourceCreateImageAtIndex(src, 0, nil) else { fatalError("No se puede leer public/logo-falla.png") }

func render(size: Int, logoFraction: CGFloat, to path: String) {
  let cs = CGColorSpace(name: CGColorSpace.sRGB)!
  let ctx = CGContext(data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0, space: cs,
                      bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue)!      // sin alfa
  ctx.setFillColor(CGColor(srgbRed: 1, green: 1, blue: 1, alpha: 1))
  ctx.fill(CGRect(x: 0, y: 0, width: size, height: size))
  ctx.interpolationQuality = .high
  let w = CGFloat(size) * logoFraction
  let h = w * CGFloat(logo.height) / CGFloat(logo.width)
  ctx.draw(logo, in: CGRect(x: (CGFloat(size) - w) / 2, y: (CGFloat(size) - h) / 2, width: w, height: h))
  let out = URL(fileURLWithPath: root + "/" + path)
  let dest = CGImageDestinationCreateWithURL(out as CFURL, UTType.png.identifier as CFString, 1, nil)!
  CGImageDestinationAddImage(dest, ctx.makeImage()!, nil)
  guard CGImageDestinationFinalize(dest) else { fatalError("No se pudo escribir \(path)") }
  print("✔ \(path)  \(size)x\(size)")
}

let assets = "ios/App/App/Assets.xcassets"
render(size: 1024, logoFraction: 0.80, to: "\(assets)/AppIcon.appiconset/AppIcon-512@2x.png")
for f in ["splash-2732x2732.png", "splash-2732x2732-1.png", "splash-2732x2732-2.png"] {
  render(size: 2732, logoFraction: 0.26, to: "\(assets)/Splash.imageset/\(f)")
}
