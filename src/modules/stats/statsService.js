/**
 * Live aggregate statistics service.
 * Counts only connected, authenticated, unmatched users and valid active pairs.
 * Never exposes user IDs, usernames, or waiting list identities.
 */
export function createStatsService(redis) {
  async function getLiveStats() {
    const [onlineUnmatchedFemales, onlineUnmatchedMales, activePairs] =
      await Promise.all([
        redis.scard('online:unmatched:female'),
        redis.scard('online:unmatched:male'),
        redis.scard('active:pairs'),
      ]);

    return {
      onlineUnmatchedFemales: Number(onlineUnmatchedFemales) || 0,
      onlineUnmatchedMales: Number(onlineUnmatchedMales) || 0,
      activePairs: Number(activePairs) || 0,
    };
  }

  return { getLiveStats };
}
