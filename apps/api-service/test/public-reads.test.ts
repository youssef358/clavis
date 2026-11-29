import { afterEach, describe, expect, it, vi } from "vitest";
import { GithubSignInExpiredError } from "../src/auth/github-token.js";
import {
  GithubInstallationUnavailableError,
  GithubUserTokenRejectedError,
  type GithubReader,
} from "../src/github/client.js";
import { readPublicly, type PublicReadAccess } from "../src/github/public-reads.js";

/** A member's sign-in, as getGithubAccessToken hands it out: each renewal gives the next token. */
function memberToken(tokens: Array<string | null>) {
  const asked: Array<{ rejected?: string } | undefined> = [];
  const userToken = vi.fn((options?: { rejected?: string }) => {
    asked.push(options);
    return Promise.resolve(tokens[asked.length - 1] ?? null);
  });
  return { userToken, asked };
}

function access(
  platformInstallationId: string | null,
  userToken: PublicReadAccess["userToken"],
): PublicReadAccess {
  return { platformInstallationId, userToken };
}

/** Every reader a read was made as, in order; `answer` decides what GitHub says to each. */
function recordingRead(answer: (reader: GithubReader) => string) {
  const readers: GithubReader[] = [];
  const read = async (reader: GithubReader) => {
    readers.push(reader);
    await Promise.resolve();
    return answer(reader);
  };
  return { read, readers };
}

const unavailable = (id: string) =>
  new GithubInstallationUnavailableError(`GitHub minted no token for installation ${id} (404).`);
const rejected = () => new GithubUserTokenRejectedError("GitHub refused the token (401).");

afterEach(() => {
  vi.restoreAllMocks();
});

describe("readPublicly", () => {
  it("reads through the platform installation first, and never fetches the member's token", async () => {
    const member = memberToken(["ghu_1"]);
    const { read, readers } = recordingRead(() => "found");

    expect(await readPublicly(access("plat", member.userToken), ["inst-org"], read)).toBe("found");
    expect(readers).toEqual([{ installationId: "plat" }]);
    expect(member.userToken).not.toHaveBeenCalled();
  });

  it("reads through the Organization's own installation when no platform installation is set", async () => {
    const member = memberToken(["ghu_1"]);
    const { read, readers } = recordingRead(() => "found");

    expect(await readPublicly(access(null, member.userToken), ["inst-org"], read)).toBe("found");
    expect(readers).toEqual([{ installationId: "inst-org" }]);
    expect(member.userToken).not.toHaveBeenCalled();
  });

  it("skips an installation GitHub mints no token for, with a warning, and reads through the next", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const member = memberToken(["ghu_1"]);
    const { read, readers } = recordingRead((reader) => {
      if ("installationId" in reader && reader.installationId === "plat") throw unavailable("plat");
      return "found";
    });

    expect(await readPublicly(access("plat", member.userToken), ["inst-org"], read)).toBe("found");
    expect(readers).toEqual([{ installationId: "plat" }, { installationId: "inst-org" }]);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0]?.join(" "))).toContain("plat");
    expect(member.userToken).not.toHaveBeenCalled();
  });

  it("tries an installation once when the platform's is also the Organization's", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const member = memberToken(["ghu_1"]);
    const { read, readers } = recordingRead((reader) => {
      if ("installationId" in reader && reader.installationId === "inst") throw unavailable("inst");
      return "found";
    });

    await readPublicly(access("inst", member.userToken), ["inst", "inst-2"], read);

    expect(readers).toEqual([{ installationId: "inst" }, { installationId: "inst-2" }]);
  });

  it("reads with the member's token when no installation gives one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const member = memberToken(["ghu_1"]);
    const { read, readers } = recordingRead((reader) => {
      if ("installationId" in reader) throw unavailable(reader.installationId);
      return "found";
    });

    expect(await readPublicly(access("plat", member.userToken), [], read)).toBe("found");
    expect(readers).toEqual([{ installationId: "plat" }, { userToken: "ghu_1" }]);
    expect(member.asked).toEqual([undefined]);
  });

  it("renews the member's token once and reads again when GitHub refuses it", async () => {
    const member = memberToken(["ghu_1", "ghu_2"]);
    const { read, readers } = recordingRead((reader) => {
      if ("userToken" in reader && reader.userToken === "ghu_1") throw rejected();
      return "found";
    });

    expect(await readPublicly(access(null, member.userToken), [], read)).toBe("found");
    expect(readers).toEqual([{ userToken: "ghu_1" }, { userToken: "ghu_2" }]);
    expect(member.asked).toEqual([undefined, { rejected: "ghu_1" }]);
  });

  it("gives up after one renewal: GitHub's second refusal reaches the caller", async () => {
    const member = memberToken(["ghu_1", "ghu_2", "ghu_3"]);
    const { read, readers } = recordingRead(() => {
      throw rejected();
    });

    await expect(readPublicly(access(null, member.userToken), [], read)).rejects.toBeInstanceOf(
      GithubUserTokenRejectedError,
    );
    expect(readers).toHaveLength(2);
    expect(member.asked).toEqual([undefined, { rejected: "ghu_1" }]);
  });

  it("lets a refused renewal reach the caller, with no second read", async () => {
    const userToken = vi.fn((options?: { rejected?: string }) =>
      options?.rejected
        ? Promise.reject(new GithubSignInExpiredError("GitHub refused to refresh the sign-in."))
        : Promise.resolve("ghu_1"),
    );
    const { read, readers } = recordingRead(() => {
      throw rejected();
    });

    await expect(readPublicly(access(null, userToken), [], read)).rejects.toBeInstanceOf(
      GithubSignInExpiredError,
    );
    expect(readers).toEqual([{ userToken: "ghu_1" }]);
  });

  it("reads anonymously when the member has no GitHub token", async () => {
    const member = memberToken([null]);
    const { read, readers } = recordingRead(() => "found");

    expect(await readPublicly(access(null, member.userToken), [], read)).toBe("found");
    expect(readers).toEqual([{ userToken: null }]);
  });

  it("lets any other failure reach the caller without trying another credential", async () => {
    const member = memberToken(["ghu_1"]);
    const outage = Object.assign(new Error("Service Unavailable"), { status: 503 });
    const { read, readers } = recordingRead(() => {
      throw outage;
    });

    await expect(readPublicly(access("plat", member.userToken), ["inst-org"], read)).rejects.toBe(
      outage,
    );
    expect(readers).toEqual([{ installationId: "plat" }]);
    expect(member.userToken).not.toHaveBeenCalled();
  });
});
