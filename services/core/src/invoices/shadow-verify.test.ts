import { describe, expect, mock, test } from "bun:test"
import { shadowVerify } from "./shadow-verify"

describe("shadowVerify", () => {
  test("a throwing rerun does not reject or change the caller's flow", async () => {
    const rerun = mock(() => Promise.reject(new Error("app role query failed")))
    expect(() => shadowVerify("account-1", { id: "row-1" }, rerun)).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(rerun).toHaveBeenCalled()
  })
})
