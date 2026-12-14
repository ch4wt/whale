import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from '@rspack/cli'
import { rspack, type Configuration } from '@rspack/core'

const dev = process.env.NODE_ENV !== 'production'
const targets = ['chrome >= 105', 'edge >= 105', 'safari >= 16', 'firefox >= 110']
const root = path.dirname(fileURLToPath(import.meta.url))
const cssLoader = { loader: 'builtin:lightningcss-loader', options: { targets } }

type ConfigOptions = { apiOrigin?: string; devServer?: Configuration['devServer'] }

/** 读取客户端版本号：优先环境变量 APP_VERSION，其次根目录 VERSION，最后回退 package.json */
const resolveAppVersion = (): string => {
  const fromEnv = process.env.APP_VERSION?.trim()
  if (fromEnv) return fromEnv.startsWith('v') ? fromEnv : `v${fromEnv}`
  try {
    const rootVersion = fs.readFileSync(path.resolve(root, '../../VERSION'), 'utf8').trim()
    if (rootVersion) return rootVersion.startsWith('v') ? rootVersion : `v${rootVersion}`
  } catch {
    // ignore missing root VERSION
  }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve(root, 'package.json'), 'utf8')) as {
      version?: string
    }
    const pkgVer = pkg.version?.trim()
    if (pkgVer) return pkgVer.startsWith('v') ? pkgVer : `v${pkgVer}`
  } catch {
    // ignore
  }
  return 'v0.1.1'
}

const appVersion = resolveAppVersion()

/** 联调目标：/api 与 /v1 转发到哪个后端 */
const proxyTarget = process.env.DS_API_BASE || 'http://nlb-mzyxzqfly9br3tjbzz.cn-beijing.nlb.aliyuncsslb.com'

export const createConfig = ({
  apiOrigin = process.env.DS_API_ORIGIN ?? '',
  devServer,
}: ConfigOptions = {}): Configuration => ({
  mode: dev ? 'development' : 'production',
  entry: './src/main.tsx',
  output: {
    path: path.resolve(root, 'dist'),
    // 运行时按当前脚本地址推导资源路径，file:// 下异步 chunk、字体都按相对位置加载
    publicPath: 'auto',
    filename: 'static/js/[name].[contenthash:8].js',
    chunkFilename: 'static/js/async/[name].[contenthash:8].js',
    cssFilename: 'static/css/[name].[contenthash:8].css',
    cssChunkFilename: 'static/css/async/[name].[contenthash:8].css',
    assetModuleFilename: 'static/media/[name].[contenthash:8][ext]',
    clean: true,
  },
  devtool: dev ? 'cheap-module-source-map' : false,
  // 开发模式预编译异步模块，保持首次加载代码高亮和公式时的页面状态
  lazyCompilation: false,
  resolve: {
    extensions: ['.tsx', '.ts', '.js'],
    // 将 .js 导入路径解析到同名 .ts、.tsx 或 .js 文件
    extensionAlias: { '.js': ['.ts', '.tsx', '.js'] },
  },
  module: {
    // CSS Modules 使用默认导出：`import styles from './x.module.css'`
    parser: { 'css/module': { namedExports: false } },
    generator: { 'css/module': { localIdentName: '[local]-[hash:6]' } },
    rules: [
      { test: /\.module\.css$/, type: 'css/module', use: [cssLoader] },
      { test: /\.css$/, exclude: /\.module\.css$/, type: 'css', use: [cssLoader] },
      {
        test: /\.(j|t)sx?$/,
        exclude: /[\\/]node_modules[\\/]/,
        loader: 'builtin:swc-loader',
        options: {
          jsc: {
            parser: { syntax: 'typescript', tsx: true },
            transform: { react: { runtime: 'automatic', development: dev } },
            externalHelpers: true,
          },
          env: { targets },
        },
        type: 'javascript/auto',
      },
      { test: /\.(woff2?|ttf)$/, type: 'asset/resource' },
    ],
  },
  plugins: [
    // 经典 defer 脚本支持 file:// 页面的资源加载
    new rspack.HtmlRspackPlugin({
      template: './src/index.html',
      scriptLoading: 'defer',
    }),
    new rspack.DefinePlugin({
      __API_ORIGIN__: JSON.stringify(apiOrigin),
      __APP_VERSION__: JSON.stringify(appVersion),
    }),
    new rspack.CopyRspackPlugin({
      patterns: [{ from: path.resolve(root, 'public'), to: '.' }],
    }),
  ],
  performance: { hints: false },
  devServer: {
    port: 8090,
    hot: true,
    // 开发服务器同源转发，绕开 /api 没有 CORS 头的问题
    proxy: [
      { context: ['/api', '/v1', '/avatars'], target: proxyTarget, changeOrigin: true },
    ],
    ...devServer,
  },
})

// eslint-disable-next-line import/no-default-export
export default defineConfig(createConfig())
