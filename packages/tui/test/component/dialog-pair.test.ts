import { expect, test } from "bun:test"
import { copyPairingLink, openPairingLink, pairingInfo, primaryPairingLink } from "../../src/component/dialog-pair"

test("prefers localhost for an advertised loopback server and normalizes the hostname", () => {
  const info = pairingInfo(
    { urls: ["http://127.0.0.1:4096", "https://remote.example:8443"] },
    { code: "abc123", expires_in: 600 },
  )
  expect(info.links).toEqual([
    "http://127.0.0.1:4096/auth/connect/abc123",
    "https://remote.example:8443/auth/connect/abc123",
  ])
  expect(info.loopback).toBeTrue()
  expect(info.localhost).toBe("http://localhost:4096/auth/connect/abc123")
  expect(info.minutes).toBe(10)
  expect(primaryPairingLink(info)).toBe("http://localhost:4096/auth/connect/abc123")
})

test("uses the advertised remote link when no loopback listener is available", () => {
  const info = pairingInfo({ urls: ["https://remote.example:8443"] }, { code: "abc123", expires_in: 120 })
  expect(info.loopback).toBeFalse()
  expect(info.localhost).toBeUndefined()
  expect(info.links).toEqual(["https://remote.example:8443/auth/connect/abc123"])
  expect(primaryPairingLink(info)).toBe("https://remote.example:8443/auth/connect/abc123")
  expect(primaryPairingLink(undefined)).toBeUndefined()
})

test("does not pick localhost when the connected server is remote", () => {
  const info = pairingInfo(
    { urls: ["http://127.0.0.1:4096", "https://remote.example:8443"] },
    { code: "abc123", expires_in: 600 },
    { local: false },
  )
  expect(info.localhost).toBeUndefined()
  expect(info.loopback).toBeTrue()
  expect(primaryPairingLink(info)).toBe("https://remote.example:8443/auth/connect/abc123")
})

test("copy and open failures surface error notifications", async () => {
  const notices: Array<{ message: string; variant: string }> = []
  const url = "http://localhost:4096/auth/connect/abc123"

  await copyPairingLink(
    url,
    {
      write: async () => {
        throw new Error("clipboard denied")
      },
    },
    (message, variant) => notices.push({ message, variant }),
  )
  expect(notices).toEqual([{ message: "clipboard denied", variant: "error" }])

  let opened = ""
  await openPairingLink(
    url,
    async (target) => {
      opened = target
      throw new Error("browser unavailable")
    },
    (message, variant) => notices.push({ message, variant }),
  )
  expect(opened).toBe(url)
  expect(notices.at(-1)).toEqual({ message: "browser unavailable", variant: "error" })

  notices.length = 0
  await copyPairingLink(url, { write: async () => {} }, (message, variant) => notices.push({ message, variant }))
  expect(notices).toEqual([{ message: "Pairing link copied", variant: "success" }])
})
