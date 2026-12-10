// bun 1.4 起，"jsx": "preserve" 的 TSX 会按自动运行时生成代码，注入
// `solid-js/jsx-dev-runtime`。solid 把该子路径映射到不含 jsx/jsxDEV 的
// dist/solid.js，测试加载即抛 SyntaxError。
//
// 转接到 h 模式的真实运行时（生产构建由 vite-plugin-solid 的 babel 预置处理，
// 不走这个文件）。tsconfig paths 同名指过来，调用方无感知。
//
// 注意：改用 app 那套 babel 预载在 ui 里行不通——babel-preset-solid 会把模板提升到
// 模块顶层，而 bun 测试把 solid-js/web 解析成服务端构建，导入即抛
// "Client-only API called on the server side"（实测 171 → 139 pass）。
export { Fragment, jsx, jsxDEV, jsxs } from "solid-js/h/jsx-runtime"
