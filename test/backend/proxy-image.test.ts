import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import { DEFAULT_PROXY_IMAGE, resolveProxyImage } from "../../lib/backend/network-policy";

describe("egress proxy image", () => {
  it("uses a Node image regardless of the task box image", () => {
    assert.equal(resolveProxyImage({}), DEFAULT_PROXY_IMAGE);
    assert.match(DEFAULT_PROXY_IMAGE, /^node:/);
  });

  it("honours GG_PROXY_IMAGE and ignores a blank override", () => {
    assert.equal(resolveProxyImage({ GG_PROXY_IMAGE: "node:24-bookworm" }), "node:24-bookworm");
    assert.equal(resolveProxyImage({ GG_PROXY_IMAGE: "  " }), DEFAULT_PROXY_IMAGE);
  });
});
