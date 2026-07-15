export class DaybookError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "DaybookError";
    this.code = code;
  }
}

export function fail(code, message) {
  throw new DaybookError(code, message);
}
