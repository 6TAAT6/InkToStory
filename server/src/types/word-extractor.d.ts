declare module 'word-extractor' {
  interface ExtractedDocument {
    getBody(): string;
    getFootnotes(): string;
    getEndnotes(): string;
    getHeaders(options?: { includeFooters?: boolean }): string;
  }

  class WordExtractor {
    extract(input: string | Buffer): Promise<ExtractedDocument>;
  }

  export default WordExtractor;
}
