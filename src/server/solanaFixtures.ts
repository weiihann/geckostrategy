/**
 * What api.mainnet-beta.solana.com (agave 4.4.2) answered on 2026-12-03, bodies as it sent them. Only *.test.ts files
 * import this. Nothing was sent to the chain for any of them.
 *
 * - REAL_FAILED_DEPOSIT: Jupiter's real limit buy of WIF for the test wallet (realDeposits.ts) after the wallet signed it,
 *   simulated with its signature checked. The wallet holds no SOL and no USDC, so Solana stopped at the signature.
 *   `pre` is getMultipleAccounts on the deposit's account keys, read afterwards; the account states are the same ones
 *   the simulation started from, since nothing moved. The associated token program's 140 KB of code, which nothing
 *   here reads, is left out of `pre`.
 * - REAL_SUCCEEDED_TRANSFER: a 0.0005 SOL transfer from a funded account, simulated without a signature check (the
 *   account is not ours), for what a success looks like. `pre` is the same three accounts read just before.
 * - REAL_BALANCES and REAL_USDC_ACCOUNT: that funded account's SOL, its USDC, and the token account holding it.
 * - REAL_EMPTY_BALANCES: the test wallet's SOL and USDC.
 */
import { REAL_DEPOSITS } from "../../web/src/jupiter/realDeposits";

/** The funded account REAL_SUCCEEDED_TRANSFER and REAL_BALANCES are about. A busy fee account nobody signs as here. */
export const FUNDED_ACCOUNT = "CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM";

export const REAL_FAILED_DEPOSIT = {
  /** The deposit as Jupiter crafted it, with its signature zeroed. The account keys are those of the capture. */
  transaction: REAL_DEPOSITS[0]?.crafted.transaction ?? "",
  /** The same deposit after the test wallet signed it, exactly as the drawer hands a signed deposit to /simulate. */
  signedTransaction: "A3mtFcL2qAXpwsySl65yWaR4CBQ6JqVf+GUwsU8L2dd2QBeMLYRiHoifrhKiZY7hY/Xco3vm+A8rRAaRkdaI1gQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAMCBg3oZTf3s/Kd9clKOn0X0oUAPDgZgQRdT5pUhvlWjIyo44/jkRMQhgqFb7bGPq5HqyKvbjsI60gdda4auTBJYB9HDUjHKsrOFPVwGfmQFwHHgWST75hdcLkGE1QZ/OgrO9VNBZan6CFbsQgf41AQ2OCYXOTwa/i2QJayTcMaVo8p5QGZddEp2vNSNrLs3wNd6WweJ3r3BRdIBAh1tm2QLDmGayQdMUoFNHmXY4AUB7w+oD5g+Rl7ZOXRZjigyX/ZtXD/kZX4VxVybLRaobUhYp8wr22RCR29VEeTJIDzj/Q3MwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAjJclj04kifG7PRApFI4NgwtaE5na/xCEBI572Nvp+FkDBkZv5SEXMv/srbpyw5vnvIzlu8X3EmssQ5s6QAAAAMX5+zL0kRGrIMM/JZj8g2wRPikYgawh7ikWk5QBEkTkxvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWEG3fbh12Whk9nL4UbO63msHLSF7V9bN5E6jPWFfv8AqckQvIBaaJf16LAH4ve3KiohfW0yCqp5NeV9c26aftXlBwkABQKQXwEACQAJAwiPDgAAAAAACAYABgAKBwwBAQgGAAUBCgcMAQEHAwADAXwDAAAAj+ORExCGCoVvtsY+rkerIq9uOwjrSB11rhq5MElgH0cgAAAAAAAAAGYyOGUwNjc4ZDJmNDY0YjBlNmVkNGRiNGNmOGI2MzRhOLYWAAAAAAClAAAAAAAAAAbd9uHXZaGT2cvhRs7reawctIXtX1s3kTqM9YV+/wCpDAIDCyESj+ORExCGCoVvtsY+rkerIq9uOwjrSB11rhq5MElgH0cMBQQLAwACCgyAlpgAAAAAAAY=",
  simulated: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476916792
    },
    "value": {
      "accounts": [
        null, null, null, null, null, null, null, null, null, null, null, null, null
      ],
      "err": "SignatureFailure",
      "fee": null,
      "innerInstructions": null,
      "loadedAccountsDataSize": 0,
      "loadedAddresses": {
        "readonly": [],
        "writable": []
      },
      "logs": [],
      "postBalances": null,
      "postTokenBalances": null,
      "preBalances": null,
      "preTokenBalances": null,
      "replacementBlockhash": null,
      "returnData": null,
      "unitsConsumed": 0
    }
  },
  "id": 1
},
  pre: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476918649
    },
    "value": [
      null, null,
      {
        "data": [
          "",
          "base64"
        ],
        "executable": false,
        "lamports": 1773080,
        "owner": "11111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 0
      },
      null, null, null, null,
      {
        "data": [
          "c29sYW5hX3N5c3RlbV9wcm9ncmFt",
          "base64"
        ],
        "executable": true,
        "lamports": 1,
        "owner": "NativeLoader1111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 21
      },
      {
        "data": [
          "",
          "base64"
        ],
        "executable": true,
        "lamports": 3388612899,
        "owner": "BPFLoader2111111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 105032
      },
      {
        "data": [
          "Y29tcHV0ZV9idWRnZXRfcHJvZ3JhbQ==",
          "base64"
        ],
        "executable": true,
        "lamports": 1,
        "owner": "NativeLoader1111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 22
      },
      {
        "data": [
          "AAAAAA4EesA+DPAMJ/KLCHOzM3gAvuvhNFFzXHWwlBt0+H3qnOXjsG+MAwAGAQAAAAAOBHrAPgzwDCfyiwhzszN4AL7r4TRRc1x1sJQbdPh96g==",
          "base64"
        ],
        "executable": false,
        "lamports": 529176697868,
        "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        "rentEpoch": 18446744073709551615,
        "space": 82
      },
      {
        "data": [
          "AQAAAJj+huiNm+Lqi8HMpIeLKYjCQPUrhCS/tA7Rot3LXhmbgqoAi3v5HAAGAQEAAABicKqKWcWUBbRShshncubNEm6bil06OFNtN/e0FOi2Zw==",
          "base64"
        ],
        "executable": false,
        "lamports": 563953567918,
        "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        "rentEpoch": 18446744073709551615,
        "space": 82
      },
      {
        "data": [
          "AgAAACfxkLHTr5i4znFMROjK3/n4/EXLjl+sQgLv+BENl903",
          "base64"
        ],
        "executable": true,
        "lamports": 240230698,
        "owner": "BPFLoaderUpgradeab1e11111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 36
      }
    ]
  },
  "id": 1
},
};

export const REAL_SUCCEEDED_TRANSFER = {
  simulated: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476917201
    },
    "value": {
      "accounts": [
        {
          "data": [
            "",
            "base64"
          ],
          "executable": false,
          "lamports": 545040658026,
          "owner": "11111111111111111111111111111111",
          "rentEpoch": 18446744073709551615,
          "space": 0
        },
        {
          "data": [
            "AQAAAJj+huiNm+Lqi8HMpIeLKYjCQPUrhCS/tA7Rot3LXhmb7VtMS3z5HAAGAQEAAABicKqKWcWUBbRShshncubNEm6bil06OFNtN/e0FOi2Zw==",
            "base64"
          ],
          "executable": false,
          "lamports": 563954067918,
          "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          "rentEpoch": 18446744073709551615,
          "space": 82
        },
        {
          "data": [
            "c29sYW5hX3N5c3RlbV9wcm9ncmFt",
            "base64"
          ],
          "executable": true,
          "lamports": 1,
          "owner": "NativeLoader1111111111111111111111111111111",
          "rentEpoch": 18446744073709551615,
          "space": 21
        }
      ],
      "err": null,
      "fee": 5000,
      "innerInstructions": null,
      "loadedAccountsDataSize": 295,
      "loadedAddresses": {
        "readonly": [],
        "writable": []
      },
      "logs": [
        "Program 11111111111111111111111111111111 invoke [1]",
        "Program 11111111111111111111111111111111 success"
      ],
      "postBalances": [
        545040658026,
        563954067918,
        1
      ],
      "postTokenBalances": [],
      "preBalances": [
        545041163026,
        563953567918,
        1
      ],
      "preTokenBalances": [],
      "replacementBlockhash": null,
      "returnData": null,
      "unitsConsumed": 150
    }
  },
  "id": 1
},
  pre: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476917201
    },
    "value": [
      {
        "data": [
          "",
          "base64"
        ],
        "executable": false,
        "lamports": 545041163026,
        "owner": "11111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 0
      },
      {
        "data": [
          "AQAAAJj+huiNm+Lqi8HMpIeLKYjCQPUrhCS/tA7Rot3LXhmb7VtMS3z5HAAGAQEAAABicKqKWcWUBbRShshncubNEm6bil06OFNtN/e0FOi2Zw==",
          "base64"
        ],
        "executable": false,
        "lamports": 563953567918,
        "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
        "rentEpoch": 18446744073709551615,
        "space": 82
      },
      {
        "data": [
          "c29sYW5hX3N5c3RlbV9wcm9ncmFt",
          "base64"
        ],
        "executable": true,
        "lamports": 1,
        "owner": "NativeLoader1111111111111111111111111111111",
        "rentEpoch": 18446744073709551615,
        "space": 21
      }
    ]
  },
  "id": 1
},
};

export const REAL_BALANCES = {
  balance: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476917309
    },
    "value": 545041163026
  },
  "id": 1
},
  usdcAccounts: {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "slot": 476917309,
      "apiVersion": "4.3.0-beta.2"
    },
    "value": [
      {
        "pubkey": "CN371Div8bqcEqq2grrGQfBX7geFLgHATEFMNLEuQs1U",
        "account": {
          "lamports": 2039280,
          "data": {
            "program": "spl-token",
            "parsed": {
              "info": {
                "isNative": false,
                "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                "owner": "CebN5WGQ4jvEPvsVU4EoHEpgzq1VV7AbicfhtW4xC9iM",
                "state": "initialized",
                "tokenAmount": {
                  "amount": "351548385",
                  "decimals": 6,
                  "uiAmount": 351.548385,
                  "uiAmountString": "351.548385"
                }
              },
              "type": "account"
            },
            "space": 165
          },
          "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
          "executable": false,
          "rentEpoch": 18446744073709552000,
          "space": 165
        }
      }
    ]
  },
  "id": 1
},
};

export const REAL_EMPTY_BALANCES = {
  balance: {"jsonrpc": "2.0", "result": {"context": {"apiVersion": "4.4.2", "slot": 476915272}, "value": 0}, "id": 1},
  usdcAccounts: {"jsonrpc": "2.0", "result": {"context": {"slot": 476915272, "apiVersion": "4.3.0-beta.2"}, "value": []}, "id": 1},
};

export const REAL_USDC_ACCOUNT = {
  "jsonrpc": "2.0",
  "result": {
    "context": {
      "apiVersion": "4.4.2",
      "slot": 476917309
    },
    "value": {
      "data": [
        "xvp6877brTo9ZfNqq8l0MbG75MLS9uDkfKYCA0UvXWGtEeak/ClEpPqCUb74FUJuG/soxrZkZndgfGrZ9WamRuEz9BQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
        "base64"
      ],
      "executable": false,
      "lamports": 2039280,
      "owner": "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
      "rentEpoch": 18446744073709552000,
      "space": 165
    }
  },
  "id": 1
};
