const marker = /https?:\/\/[a-z0-9.-]{1,128}\.r2\.cloudflarestorage\.com|x-amz-/i;
const possibleTail = /(?:https?:\/\/[a-z0-9.-]{0,156}|https?:\/?|https?|http|htt|ht|h|x(?:-a?(?:m(?:z)?)?)?)$/i;
const delimiter = /[\s"'<>`\x00]/;
const replacement = '[redacted]';

/** Stateful so a URL or signing parameter split across chunks is redacted once. */
export class RemoteSecretFilter {
  private tail: string;
  private stripping: boolean;
  private field: boolean;
  private padding: boolean;

  constructor(state?: { tail: string; stripping: boolean; field?: boolean; padding?: boolean }) {
    this.tail = state?.tail ?? '';
    this.stripping = state?.stripping ?? false;
    this.field = state?.field ?? false;
    this.padding = state?.padding ?? false;
  }

  state() {
    return { tail: this.tail, stripping: this.stripping, field: this.field, padding: this.padding };
  }

  write(chunk: string, final = false): string {
    let text = this.tail + chunk;
    this.tail = '';
    let output = '';
    while (text.length > 0) {
      if (this.stripping) {
        if (this.field) {
          const name = /^[a-z0-9 "'\t-]*/i.exec(text)![0];
          text = text.slice(name.length);
          if (!text) return output;
          this.field = false;
          this.padding = text[0] === '=' || text[0] === ':';
          if (this.padding) text = text.slice(1);
          else this.stripping = false;
        }
        if (this.padding) {
          const padding = /^[ "'\t]*/.exec(text)![0];
          text = text.slice(padding.length);
          if (!text) return output;
          this.padding = false;
        }
      }
      if (this.stripping) {
        const end = text.search(delimiter);
        if (end < 0) return output;
        this.stripping = false;
        text = text.slice(end);
      }
      const start = marker.exec(text);
      if (start) {
        output += text.slice(0, start.index) + replacement;
        text = text.slice(start.index + start[0].length);
        this.stripping = true;
        this.field = start[0].toLowerCase() === 'x-amz-';
        continue;
      }
      const pending = final ? null : possibleTail.exec(text);
      if (pending) {
        this.tail = pending[0];
        text = text.slice(0, pending.index);
      }
      return output + text;
    }
    return output;
  }
}

export function redactRemoteSecrets(text: string): string {
  return marker.test(text) ? new RemoteSecretFilter().write(text, true) : text;
}
