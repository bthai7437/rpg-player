/** Vite turns `import url from 'file?url'` into the file's address (the worker build has no vite/client types). */
declare module '*?url' {
  const url: string;
  export default url;
}
