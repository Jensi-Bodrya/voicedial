/** A problem with an uploaded file, worded for the customer who uploaded it. */
export class SheetReadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetReadError';
  }
}
