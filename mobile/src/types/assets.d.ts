declare module "*.txt" {
  const asset: number;
  export default asset;
}

declare module "pdfjs-dist/build/pdf" {
  export * from "pdfjs-dist/types/src/pdf";
}

declare module "pdfjs-dist/build/pdf.worker.entry" {
  const workerEntry: unknown;
  export default workerEntry;
}
