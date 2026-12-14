// Vite's `?raw` import: the file's text (the plugin SDK's files, served to plugin frames).
declare module '*?raw' {
  const text: string
  export default text
}
