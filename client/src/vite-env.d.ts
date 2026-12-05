/// <reference types="vite/client" />
declare const __APP_VERSION__: string;

declare module "@shiguredo/rnnoise-wasm/rnnoise.wasm?url" {
  const url: string;
  export default url;
}
