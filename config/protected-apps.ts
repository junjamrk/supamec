const protectedApp = /^(?:com\.apple\.(?:systempreferences|systemsettings|securityagent|terminal|keychainaccess|passwords|messages|ichat|mail)|com\.tencent\.(?:xinwechat|weworkmac)|com\.tinyspeck\.slackmacgap|org\.telegram\.|com\.supamec\.|com\.1password\.|com\.alibaba\.dingtalk|com\.electron\.lark|com\.larksuite\.)/iu

export function isProtectedApp(bundleId: string) {
  return protectedApp.test(bundleId)
}
