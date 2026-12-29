async function herokuWebSnapshot(apiGet) {
  let formationRes, dynosRes;
  try {
    [formationRes, dynosRes] = await Promise.all([
      apiGet('/formation'),
      apiGet('/dynos')
    ]);
  } catch (err) {
    throw new Error('Failed to fetch Heroku app data');
  }

  const webFormation = Array.isArray(formationRes)
    ? formationRes.find(f => f.type === 'web')
    : null;

  const targetQuantity = webFormation ? webFormation.quantity : null;

  const webDynos = Array.isArray(dynosRes)
    ? dynosRes.filter(d => d.type === 'web')
    : [];

  const upWebDynos = webDynos.filter(d => d.state === 'up');
  const startingCount = webDynos.filter(d => d.state === 'starting' || d.state === 'created').length;
  const crashedCount = webDynos.filter(d => d.state === 'crashed' || d.state === 'down' || d.state === 'error').length;

  if (targetQuantity === 0 && upWebDynos.length === 0 && webDynos.length === 0) {
    return { status: 'scaled_to_zero', target: 0, up: 0, starting: 0, crashed: 0 };
  }

  if (targetQuantity === null) {
    return { status: 'missing_formation', target: null, up: upWebDynos.length, starting: startingCount, crashed: crashedCount };
  }

  return {
    status: 'active_or_failing',
    target: targetQuantity,
    up: upWebDynos.length,
    starting: startingCount,
    crashed: crashedCount
  };
}

module.exports = { herokuWebSnapshot };
