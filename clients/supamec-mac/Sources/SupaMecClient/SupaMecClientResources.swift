import Foundation

public enum SupaMecClientResources {
  static let bundle: Bundle = {
    if let url = Bundle.main.url(forResource: "SupaMecMac_SupaMecClient", withExtension: "bundle"),
       let bundle = Bundle(url: url) { return bundle }
    return Bundle.module
  }()

  public static var figtreeFontURL: URL? {
    SupaMecClientResources.bundle.url(forResource: "figtree", withExtension: "ttf")
  }
}
