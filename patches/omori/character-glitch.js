'use strict';

(function() {
  const id = 'omori.character-glitch';
  PMJS.optimizations.register({id, owner: 'pmjs-omori', fallback: 'original character horror effects'});
  PMJS.phases.on('beforeBoot', id, function() {
    if (!PMJS.optimizations.isEnabled(id)) return;
    let graph;
    try { graph = PMJS.omori.sourceIdentity(); } catch (_) { return; }
    if (!graph.reviewed || graph.mods && !graph.mods.valid) return;

    const p = Sprite_Character.prototype;
    const Glitch = PIXI.filters.GlitchFilter;
    const dispatch = p.updateHorrorEffects;
    const noise = p.updateHorrorNoise, glitch = p.updateHorrorGlitch;
    const animate = p.updateHorrorGlitchEffect, tv = p.updateHorrorTV;
    if (!PMJS.methods.canReplace(p, 'updateHorrorEffects') ||
        !PMJS.methods.matchesSource(dispatch, '9260befd5b45556ad2fa3d618ba31a782c7b84396828aad1f27a2839d2f270fe') ||
        !PMJS.methods.matchesSource(glitch, '1dfffbc540671e82481f9d99431290422c72a8c1b036a25c68e52708457b406c') ||
        !PMJS.methods.matchesSource(animate, 'd2c5aba817a23b61afbac8f3d222aec12987c991f9afd616b18857adbe19e285') ||
        !PMJS.methods.matchesSource(Glitch, 'da4224a1ec0066b1c9371defa6db894ff5563e9d9b8b5d5de387fba0d168618f')) return;

    const owners = new WeakMap();
    const refresh = Glitch.prototype.refresh;
    p.updateHorrorEffects = function() {
      const filter = this._horrorFilters?.glitchFilter;
      if (!filter?.animated || !this._horrorFiltersGlitchSpecial || this.constructor !== Sprite_Character ||
          this.updateHorrorNoise !== noise || this.updateHorrorGlitch !== glitch ||
          this.updateHorrorGlitchEffect !== animate || this.updateHorrorTV !== tv ||
          PIXI.filters.GlitchFilter !== Glitch || graph.mods && !graph.mods.valid ||
          !this._filters?.includes(filter)) return dispatch.call(this);

      if (owners.get(filter) !== this || filter.refresh !== refresh) {
        dispatch.call(this);
        const next = this._horrorFilters.glitchFilter;
        if (next !== filter && next instanceof Glitch) owners.set(next, this);
        return;
      }

      noise.call(this);
      filter.refreshRequest = false;
      // Construction randomizes five slices (4 sizes, 4 swaps, 10 offsets).
      // Copying a different count then refreshes it before both animation calls.
      if (filter.slices !== 5) {
        for (let i = 0; i < 18; i++) Math.random();
      }
      if (filter.slices) filter.refresh();
      animate.call(this, filter);
      animate.call(this, filter);
      tv.call(this);
    };
  });
})();
