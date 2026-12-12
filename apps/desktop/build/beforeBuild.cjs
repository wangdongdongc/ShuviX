// eslint-disable-next-line @typescript-eslint/explicit-function-return-type
function configureNativeBuild(platform) {
  if (platform !== 'linux') return
  // better-sqlite3 13 的 binding.gyp 见到包内 prebuild 就不编译；
  // Electron Builder 的 buildDependenciesFromSource 也不会设置这个 GYP 变量。
  process.env.GYP_DEFINES = [process.env.GYP_DEFINES, 'force_build=1'].filter(Boolean).join(' ')
  // V8 15.6 的一处声明同时用了 [[deprecated]] 和 GNU visibility 属性，GCC 无法解析。
  // 只关闭 V8 的弃用标注，保留其原有符号可见性和 ABI。
  process.env.CXXFLAGS = [process.env.CXXFLAGS, '-UV8_DEPRECATION_WARNINGS']
    .filter(Boolean)
    .join(' ')
}

exports.default = function ({ platform }) {
  configureNativeBuild(platform.nodeName)
  return true // 仍由 electron-builder 按目标架构重编原生依赖。
}

// npm postinstall：Linux 开发机也用本地 SQLite 绑定，不依赖预编译件的 glibc。
if (require.main === module && !process.env.CI) {
  configureNativeBuild(process.platform)
  require('node:child_process').execSync('electron-rebuild -f -w better-sqlite3,node-pty', {
    stdio: 'inherit'
  })
}
