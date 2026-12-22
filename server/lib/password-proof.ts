import bcrypt from "bcryptjs";

// Compared against when the username is unknown, so the time taken does not tell which usernames exist.
const DUMMY_BCRYPT_HASH = bcrypt.hashSync("invalid-placeholder", 12);

/** True when `proof` is this account's password proof. Always runs one comparison. */
export async function proofMatches(user: { zkpCommitment: string } | undefined, proof: string): Promise<boolean> {
  const ok = await bcrypt.compare(proof, user?.zkpCommitment ?? DUMMY_BCRYPT_HASH);
  return Boolean(user) && ok;
}
