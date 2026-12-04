"""Pick and place distinct templates from a library of pallet sections."""
from collections import Counter
from dataclasses import dataclass
from functools import cached_property, lru_cache
from math import exp, prod
from random import Random
from time import monotonic

from groups import SPAWNER, SUBSTITUTE, bounds, mirrored, normalized, resolve_template, solid_counts, sufficiently_supported, translated
from packer import NORMALS, intersects, upper


BEAM_WIDTH = 7
POSITIONS_PER_SHAPE = 3
SEARCH_SECONDS = 12
GAP_SEARCH_SECONDS = 2
LABEL_TOLERANCE = 2


@dataclass
class GroupLayout:
    boxes: list
    missing: Counter
    used: tuple = ()
    shape_score: float = 0.0
    signature: tuple = ()
    saved_positions: int = 0
    outward_total: float = 0.0
    visibility: tuple = ()
    label_loss: int = 0
    sections: tuple = ()
    deck_area: int = 0
    metrics: tuple = ()


def geometry_key(boxes):
    return tuple(sorted((box["type"], box["corner_pos"], box["dims"], box["normal"]) for box in boxes))


def label_ray(box, start, end):
    direction = NORMALS[box["normal"]]
    axis = next(i for i, step in enumerate(direction) if step)
    cross_a, cross_b = (i for i in range(3) if i != axis)
    positive = direction[axis] > 0
    return (axis, positive, (end if positive else start)[axis],
            cross_a, cross_b, (start[cross_a] + end[cross_a]) / 2, (start[cross_b] + end[cross_b]) / 2)


def visible_rays(rays, obstacles):
    for ray in rays:
        axis, positive, face, a, b, x, y = ray
        # The parcel's own bounds end at its face and fail the strict forward test.
        for low, high in obstacles:
            if ((high[axis] > face if positive else low[axis] < face)
                    and low[a] <= x <= high[a] and low[b] <= y <= high[b]):
                break
        else:
            yield ray


def visibility_loss(visibility):
    return sum(max(0, abs(reference - len(rays)) - LABEL_TOLERANCE) for reference, rays in visibility)


def visible_count(visibility):
    return sum(len(rays) for _, rays in visibility)


def label_exposure(boxes, pallet):
    if not boxes:
        return 0
    return len(Surface(boxes, pallet).rays) / len(boxes)


def support_area(low, high, supports):
    """Supporting faces at one height have disjoint interiors after collision checks."""
    area = 0
    x, y = low[:2]
    right, back = high[:2]
    for start, end in supports:
        if start[0] < right and end[0] > x and start[1] < back and end[1] > y:
            area += (min(right, end[0]) - max(x, start[0])) * (min(back, end[1]) - max(y, start[1]))
    return area


class Shape:
    def __init__(self, boxes):
        self.boxes = boxes
        self.size = bounds(boxes)[1]
        self.bounds = [(box["corner_pos"], upper(box)) for box in boxes]
        self.edges = [{value[axis] for ends in self.bounds for value in ends} for axis in (0, 1)]
        rays = (label_ray(box, start, end) for box, (start, end) in zip(boxes, self.bounds))
        # A downward ray inside the pallet is blocked by its deck at any allowed height.
        self.rays = tuple(visible_rays((ray for ray in rays if ray[:2] != (2, False)), self.bounds))
        self.facing = tuple(sum(1 if ray[1] else -1 for ray in self.rays if ray[0] == i) for i in (0, 1))
        tops = {}
        for start, end in self.bounds:
            tops.setdefault(end[2], []).append((start, end))
        self.support = [support_area(start, end, tops.get(start[2], ())) for start, end in self.bounds]
        self.areas = [(end[0] - start[0]) * (end[1] - start[1]) for start, end in self.bounds]
        self.floor_stability = (
            sum(1 if start[2] == 0 else supported / area
                for (start, _), supported, area in zip(self.bounds, self.support, self.areas)) / len(self.boxes)
            if all(start[2] == 0 or 5 * supported >= 3 * area
                   for (start, _), supported, area in zip(self.bounds, self.support, self.areas)) else None
        )
        self.deck = [(start, end) for start, end in self.bounds if start[2] == 0]
        volumes = [prod(box["dims"]) for box in boxes]
        self.volume = sum(volumes)
        self.moment = tuple(sum(volume * (2 * box["corner_pos"][i] + box["dims"][i])
                                for box, volume in zip(boxes, volumes)) for i in (0, 1))
        self.base_area = sum(self.areas[i] for i, (start, _) in enumerate(self.bounds) if start[2] == 0)
        self.extent_key = tuple(sorted(self.bounds))
        self.corner_cache = {}

    def corner_gaps_at(self, x, y, pallet):
        key = x, y, pallet[0], pallet[1]
        if key not in self.corner_cache:
            deck = [((a[0] + x, a[1] + y), (b[0] + x, b[1] + y)) for a, b in self.deck]
            if len(self.corner_cache) >= 512:
                self.corner_cache.clear()
            self.corner_cache[key] = corner_distances(deck, pallet)
        return self.corner_cache[key]

    @cached_property
    def orientations(self):
        reflected_x = mirrored(self.boxes, self.size, 0)
        reflected_y = mirrored(self.boxes, self.size, 1)
        seen = {geometry_key(self.boxes)}
        options = [self]
        for boxes in (reflected_x, reflected_y, mirrored(reflected_x, self.size, 1)):
            key = geometry_key(boxes)
            if key not in seen:
                options.append(Shape(boxes))
                seen.add(key)
        return options

    def outward(self, point, pallet):
        """Give each horizontal label a vote for its corresponding outer edge."""
        score = 0
        for i, votes in enumerate(self.facing):
            span = pallet[i] - self.size[i]
            if span > 0:
                score += votes * (2 * point[i] / span - 1)
        return score / len(self.boxes)


def shapes(group, stock, cap, pallet, rng):
    """Try both tall and short versions of dynamic groups before placing them."""
    boxes = group["boxes"]
    markers = [box for box in boxes if box.get("kind") == SPAWNER]
    fixed = solid_counts(boxes)
    if not markers:
        variants = [(boxes, stock - fixed)]
    else:
        height = bounds([box for box in boxes if box.get("kind") != SUBSTITUTE])[1][2]
        step = min(box["dims"][2] for box in markers)
        budgets = dict.fromkeys(max(1, min(cap, value)) for value in
                                (cap, cap - step, 2 * cap // 3, cap // 2, cap // 3, height))
        variants = []
        requests = [(stock, budget) for budget in budgets]
        variable = stock - fixed
        for fraction in (2, 3):
            requests.append((fixed + Counter({name: (count + fraction - 1) // fraction
                                              for name, count in variable.items()}), cap))
        distinct = set()
        for requested, budget in requests:
            try:
                expanded, left = resolve_template(boxes, requested, budget, pallet, movable=True, rng=rng)
            except ValueError:
                # A misaligned linked template can still sit beside valid alternatives in the library.
                return []
            if not expanded:
                continue
            expanded = normalized(expanded)
            key = geometry_key(expanded)
            if key not in distinct:
                variants.append((expanded, left + (stock - requested)))
                distinct.add(key)
    options = []
    for template, missing in variants:
        if any(intersects(a, b) for i, a in enumerate(template) for b in template[:i]):
            continue
        size = bounds(template)[1]
        if all(size[i] <= limit for i, limit in enumerate((*pallet[:2], cap))):
            options.append((Shape(template), missing))
    return options


def fits(shape, at, existing, supported_by, support_cache):
    x, y, z = at
    w, length, _ = shape.size
    right, back = x + w, y + length
    nearby = [(a, b) for a, b in existing if x < b[0] and a[0] < right and y < b[1] and a[1] < back]
    if not nearby and z == 0 and shape.floor_stability is not None:
        return shape.floor_stability
    stability = 0.0
    for (a, b), supported, area in zip(shape.bounds, shape.support, shape.areas):
        start = (a[0] + x, a[1] + y, a[2] + z)
        end = (b[0] + x, b[1] + y, b[2] + z)
        for lo, hi in nearby:
            if (start[0] < hi[0] and lo[0] < end[0] and start[1] < hi[1] and lo[1] < end[1]
                    and start[2] < hi[2] and lo[2] < end[2]):
                return None
        if start[2]:
            faces = supported_by.get(start[2])
            if faces:
                footprint = start, end[:2]
                if footprint not in support_cache:
                    support_cache[footprint] = support_area(start, end, faces)
                supported += support_cache[footprint]
            support = supported
            if 5 * support < 3 * area:
                return None
            stability += support / area
        else:
            stability += 1
    return stability / len(shape.boxes)


def corner_distances(rectangles, pallet):
    """Distances from each pallet corner to the closest actual footprint."""
    w, length = pallet[:2]
    near_left = near_right = far_left = far_right = w + length
    for (x, y, *_), (right, back, *_) in rectangles:
        left_gap = max(0, x, -right)
        right_gap = max(0, x - w, w - right)
        front_gap = max(0, y, -back)
        rear_gap = max(0, y - length, length - back)
        near_left = min(near_left, left_gap + front_gap)
        near_right = min(near_right, right_gap + front_gap)
        far_left = min(far_left, left_gap + rear_gap)
        far_right = min(far_right, right_gap + rear_gap)
        if near_left == near_right == far_left == far_right == 0:
            break
    return near_left, near_right, far_left, far_right


class Surface:
    def __init__(self, boxes, pallet, visibility=None):
        self.deck_extent = ((0, 0, -pallet[2]), (*pallet[:2], 0))
        self.bounds = [(box["corner_pos"], upper(box)) for box in boxes]
        self.edges = [{value[axis] for ends in self.bounds for value in ends} for axis in (0, 1)]
        self.tops = {}
        for start, end in self.bounds:
            self.tops.setdefault(end[2], []).append((start, end))
        self.envelope = bounds(boxes) if boxes else None
        self.deck = [(low, high) for low, high in self.bounds if low[2] == 0]
        self.corner_gaps = corner_distances(self.deck, pallet)
        self.fit_cache = {}
        self.obstacle_cache = {}
        self.support_cache = {}
        if visibility is None:
            all_rays = (label_ray(box, start, end) for box, (start, end) in zip(boxes, self.bounds))
            self.rays = tuple(visible_rays(all_rays, [*self.bounds, self.deck_extent]))
            self.visibility = ((len(self.rays), self.rays),) if boxes else ()
        else:
            self.visibility = visibility

    def visible_with(self, shape, point, moved):
        rays = ((axis, pos, face + point[axis], a, b, x + point[a], y + point[b])
                for axis, pos, face, a, b, x, y in shape.rays)
        new_extents = [(box["corner_pos"], upper(box)) for box in moved]
        previous = tuple((reference, tuple(visible_rays(clear_rays, new_extents)))
                         for reference, clear_rays in self.visibility)
        return (*previous, (len(shape.rays), tuple(visible_rays(rays, self.bounds))))

    def fit_at(self, shape, point):
        key = shape.extent_key, point
        if key not in self.fit_cache:
            floor, ceiling = point[2], point[2] + shape.size[2]
            interval = floor, ceiling
            if interval not in self.obstacle_cache:
                self.obstacle_cache[interval] = [(a, b) for a, b in self.bounds if floor < b[2] and a[2] < ceiling]
            self.fit_cache[key] = fits(shape, point, self.obstacle_cache[interval], self.tops, self.support_cache)
        return self.fit_cache[key]

    def poses(self, shape, pallet, cap, rng, origin=None):
        """Search deck and exposed tops, using edges and several pallet anchors."""
        low, high = self.envelope or ((0, 0, 0), (0, 0, 0))
        spans = [pallet[i] - shape.size[i] for i in (0, 1)]
        if (origin is not None and all(0 <= origin[i] <= spans[i] for i in (0, 1))
                and 0 <= origin[2] <= cap - shape.size[2]
                and self.fit_at(shape, origin) is not None):
            yield origin
        targets = [(0, 0), (spans[0], 0), (0, spans[1]), tuple(spans)]
        rng.shuffle(targets)
        if self.envelope:
            targets.append((spans[0] // 2, spans[1] // 2))
        if not self.envelope:
            targets.sort(key=lambda point: shape.outward(point, pallet), reverse=True)
            targets = [(x, y) for x, y in targets if (x, y, 0) != origin]
            for x, y in targets[:POSITIONS_PER_SHAPE]:
                point = x, y, 0
                if point != origin and self.fit_at(shape, point) is not None:
                    yield point
            return
        axes = []
        for i, span in enumerate(spans):
            edge_positions = {edge - anchor for edge in self.edges[i] for anchor in shape.edges[i]
                              if 0 <= edge - anchor <= span}
            anchors = {0, span, span // 2}
            edge_positions -= anchors
            if len(edge_positions) > 17:
                nearest = sorted(edge_positions, key=lambda x: min(abs(x - v) for v in (low[i], high[i], *anchors)))[:9]
                edge_positions = set(nearest) | set(rng.sample(sorted(edge_positions - set(nearest)), 8))
            axes.append(sorted(anchors | edge_positions))
        points = [(x, y) for x in axes[0] for y in axes[1]]
        # Try the open perimeter first and retain adjacent edge fits for later gaps.
        around = [sorted(points, key=lambda point: abs(point[0] - x) + abs(point[1] - y))[:9]
                  for x, y in targets]
        distributed = [point for column in zip(*around) for point in column]
        remainder = points[:]
        rng.shuffle(remainder)
        floor_options = list(dict.fromkeys([*distributed, *remainder] if self.envelope else targets))
        corner_before = self.corner_gaps
        heights = [z for z in sorted(self.tops) if z + shape.size[2] <= cap]
        levels = [0, *heights[:4]]
        if len(heights) > 4:
            levels += rng.sample(heights[4:], min(3, len(heights) - 4))
        for level in levels:
            found = []
            maximum = 65 if level == 0 else 26
            wanted = POSITIONS_PER_SHAPE if level == 0 else 1
            proposals = floor_options
            if level:
                supported = [(start[0] - low[0], start[1] - low[1])
                             for start, _ in self.tops[level] for low, _ in shape.bounds
                             if 0 <= start[0] - low[0] <= spans[0] and 0 <= start[1] - low[1] <= spans[1]]
                proposals = list(dict.fromkeys([*supported, *floor_options]))
            for x, y in proposals[:maximum]:
                point = x, y, level
                stability = self.fit_at(shape, point)
                if stability is not None:
                    score = stability * .35 + .65 * shape.outward(point, pallet)
                    if level == 0:
                        corner_after = shape.corner_gaps_at(x, y, pallet)
                        score += sum(max(0, old - new) for old, new in zip(corner_before, corner_after)) / sum(pallet[:2])
                        score += .28 * max(0, 1 - min(corner_after) / (min(pallet[:2]) / 2))
                    found.append((score, point))
            found.sort(key=lambda match: match[0] - rng.uniform(0, .13), reverse=True)
            for _, point in found[:wanted + 1]:
                if point != origin:
                    yield point

    def group_placements(self, template, pallet, cap, rng, origin):
        points = list(self.poses(template, pallet, cap, rng, origin))
        if not self.bounds:
            # There are no neighboring labels to protect yet. Recheck this group after packing.
            for point in points:
                moved = [translated(box, point) for box in template.boxes]
                yield template, point, moved, self.visible_with(template, point, moved)
            return
        if not points:
            for shape in template.orientations[1:]:
                points.extend(self.poses(shape, pallet, cap, rng, origin))
        width, length = (pallet[i] - template.size[i] for i in (0, 1))
        points.extend((x, y, 0) for x in (0, width) for y in (0, length))
        if origin is not None and all(0 <= origin[i] <= span for i, span in enumerate((width, length))) and (
            0 <= origin[2] <= cap - template.size[2]
        ):
            points.append(origin)
        candidates = {}
        for point in dict.fromkeys(points):
            best, best_rank = None, None
            for shape in template.orientations:
                stability = self.fit_at(shape, point)
                if stability is None:
                    continue
                moved = [translated(box, point) for box in shape.boxes]
                visibility = self.visible_with(shape, point, moved)
                rank = (visibility_loss(visibility), -visible_count(visibility),
                        -shape.outward(point, pallet), -stability)
                if best_rank is None or rank < best_rank:
                    best, best_rank = (shape, point, moved, visibility), rank
            if best is not None:
                candidates.setdefault(point[2], []).append((best_rank, best))
        for level, options in candidates.items():
            wanted = POSITIONS_PER_SHAPE if level == 0 else 1
            options.sort(key=lambda option: option[0][:2])
            for _, choice in options[:wanted]:
                yield choice
            if origin is not None:
                saved = next((choice for _, choice in options[wanted:] if choice[1] == origin), None)
                if saved:
                    yield saved


    def gap_placements(self, template, pallet, cap, deadline):
        """Try contact-aligned positions beyond the main beam's shortlist."""
        for level in (0, *sorted(self.tops)):
            if level + template.size[2] > cap:
                continue
            for shape in template.orientations:
                coordinates = []
                for i in range(2):
                    span = pallet[i] - shape.size[i]
                    edges = {0, span, *(edge - anchor for edge in self.edges[i] for anchor in shape.edges[i]
                                         if 0 <= edge - anchor <= span)}
                    coordinates.append(sorted(edges))
                for x in coordinates[0]:
                    for y in coordinates[1]:
                        if monotonic() >= deadline:
                            return
                        point = x, y, level
                        if self.fit_at(shape, point) is None:
                            continue
                        moved = [translated(box, point) for box in shape.boxes]
                        visibility = self.visible_with(shape, point, moved)
                        if not visibility_loss(visibility):
                            yield shape, point, moved, visibility
                            # Leave time to test other groups and fill more than one gap.
                            break
                    else:
                        continue
                    break


def deck_area(boxes):
    return sum(box["dims"][0] * box["dims"][1] for box in boxes if box["corner_pos"][2] == 0)


def score_geometry(low, high, deck, volume, moment, corners, pallet, cap):
    tilt = sum(abs(moment[i] / (2 * volume * pallet[i]) - .5) for i in (0, 1))
    floor_area = pallet[0] * pallet[1]
    corner_fill = sum(max(0, 1 - distance / (min(pallet[:2]) / 3)) for distance in corners)
    return (2.5 * deck / floor_area + .65 * volume / (floor_area * high)
            + .35 * corner_fill - 1.4 * sum(corners) / sum(pallet[:2])
            - .35 * tilt - .36 * high / cap - .25 * low / cap)


def extend_layout(layout, group, template, shape, point, moved, visibility, missing, origin, pallet, cap):
    boxes = [*layout.boxes, *moved]
    used = (*layout.used, group)
    saved = layout.saved_positions + (point == origin)
    outward = layout.outward_total + shape.outward(point, pallet)
    rank_bonus = (.8 * outward + .6 * saved) / len(used)
    # Merge geometric totals instead of rescanning every parcel in the existing layout.
    low, high, volume, moment, corners = layout.metrics or (point[2], 0, 0, (0, 0), (sum(pallet[:2]),) * 4)
    low = min(low, point[2])
    high = max(high, point[2] + shape.size[2])
    volume += shape.volume
    moment = tuple(moment[i] + shape.moment[i] + 2 * point[i] * shape.volume for i in (0, 1))
    area = layout.deck_area
    if point[2] == 0:
        area += shape.base_area
        if any(corners):
            corners = tuple(map(min, zip(corners, shape.corner_gaps_at(*point[:2], pallet))))
    metrics = low, high, volume, moment, corners
    score = (score_geometry(low, high, area, volume, moment, corners, pallet, cap)
             + 2.1 * visible_count(visibility) / len(boxes) + rank_bonus)
    return GroupLayout(boxes, missing, used, score, geometry_key(boxes), saved, outward, visibility,
                       visibility_loss(visibility), (*layout.sections, (template, shape, point)), area, metrics)


def quality(boxes, pallet, cap):
    low, high = bounds(boxes)
    volumes = [prod(box["dims"]) for box in boxes]
    moment = tuple(sum(volume * (2 * box["corner_pos"][i] + box["dims"][i])
                       for box, volume in zip(boxes, volumes)) for i in (0, 1))
    corners = corner_distances([(box["corner_pos"], upper(box)) for box in boxes if box["corner_pos"][2] == 0], pallet)
    return score_geometry(low[2], high[2], deck_area(boxes), sum(volumes), moment, corners, pallet, cap)



def choose_layout(finalists, names, rng, recent, slack):
    """Sample recipes first so extra placements do not dominate group selection."""
    recipes = {}
    for layout in finalists:
        key = tuple(sorted(names[i] for i in layout.used))
        recipes.setdefault(key, []).append(layout)
    for key, variants in recipes.items():
        most_visible = max(visible_count(item.visibility) for item in variants)
        recipes[key] = [item for item in variants if visible_count(item.visibility) == most_visible]
    best = max(item.shape_score for variants in recipes.values() for item in variants)
    recent_recipes = Counter(key for key, _ in recent)
    recent_groups = Counter(name for key, _ in recent for name in set(key))
    old_layouts = {signature for _, signature in recent}
    population, weights = [], []
    for key, variants in recipes.items():
        score = max(item.shape_score for item in variants)
        if score < best - slack:
            continue
        usage = sum(recent_groups[name] for name in key) / len(key)
        population.append(variants)
        weights.append(exp(3 * (score - best)) / ((1 + recent_recipes[key] * 2) * (1 + usage) ** .6))
    variants = rng.choices(population, weights=weights, k=1)[0]
    best = max(item.shape_score for item in variants)
    return rng.choices(variants, weights=[
        exp(10 * (item.shape_score - best)) * (.25 if item.signature in old_layouts else 1)
        for item in variants
    ], k=1)[0]



def refine_reflections(layout, pallet, cap):
    """Recheck early groups against their final neighbors without moving any group."""
    if len(layout.sections) < 2 or all(reference == len(rays) for reference, rays in layout.visibility):
        return layout
    sections = list(layout.sections)
    groups = [[translated(box, point) for box in shape.boxes] for _, shape, point in sections]

    def exposure(parts, choices):
        surface = Surface([box for part in parts for box in part], pallet)
        visible = set(surface.rays)
        return tuple(
            (len(shape.rays), tuple(ray for box in part
                                   if (ray := label_ray(box, box["corner_pos"], upper(box))) in visible))
            for part, (_, shape, _) in zip(parts, choices)
        )

    changed = False
    for index, (template, original, point) in enumerate(sections):
        outside = [box for j, part in enumerate(groups) if j != index for box in part]
        surface = Surface(outside, pallet)
        best = layout.label_loss, -visible_count(layout.visibility)
        selected = None
        for shape in template.orientations:
            if shape is original or surface.fit_at(shape, point) is None:
                continue
            moved = [translated(box, point) for box in shape.boxes]
            current = (template, shape, point)
            trial = [*groups[:index], moved, *groups[index + 1:]]
            variants = [*sections[:index], current, *sections[index + 1:]]
            visibility = exposure(trial, variants)
            rank = visibility_loss(visibility), -visible_count(visibility)
            if rank >= best or deck_area(moved) < deck_area(groups[index]):
                continue
            # A different footprint must still support the boxes placed above this group.
            if shape.extent_key != original.extent_key:
                combined = [*outside, *moved]
                if not all(sufficiently_supported(box, combined) for box in outside
                           if box["corner_pos"][2] > point[2]):
                    continue
            best, selected = rank, (moved, current, visibility)
        if selected:
            groups[index], sections[index], layout.visibility = selected
            layout.label_loss = best[0]
            changed = True
    if changed:
        layout.boxes = [box for part in groups for box in part]
        layout.sections = tuple(sections)
        layout.signature = geometry_key(layout.boxes)
        layout.deck_area = deck_area(layout.boxes)
        layout.outward_total = sum(shape.outward(point, pallet) for _, shape, point in sections)
        size = len(sections)
        low, high = bounds(layout.boxes)
        moments = tuple(sum(shape.moment[i] + 2 * point[i] * shape.volume for _, shape, point in sections)
                        for i in (0, 1))
        corners = corner_distances([(box["corner_pos"], upper(box)) for box in layout.boxes
                                    if box["corner_pos"][2] == 0], pallet)
        layout.metrics = low[2], high[2], sum(shape.volume for _, shape, _ in sections), moments, corners
        layout.shape_score = (quality(layout.boxes, pallet, cap)
                              + 2.1 * visible_count(layout.visibility) / len(layout.boxes)
                              + (.8 * layout.outward_total + .6 * layout.saved_positions) / size)
    return layout



def group_steps(groups, requested, pallet, cap, *, rng=None, recent=()):
    """Explore subsets and placements, then sample from similarly good layouts."""
    rng = rng if rng is not None else Random()
    fixed = [solid_counts(group["boxes"]) for group in groups]
    dynamic = [{box["type"] for box in group["boxes"] if box.get("kind") in (SPAWNER, SUBSTITUTE)} for group in groups]
    types = [tuple(sorted(set(counts) | variable)) for counts, variable in zip(fixed, dynamic)]
    names = [group["name"] for group in groups]
    spread = [(high[0] - low[0]) * (high[1] - low[1]) for low, high in
              (bounds(group["boxes"]) for group in groups)]

    @lru_cache(maxsize=None)
    def static_shapes(i):
        return tuple(shape for shape, _ in shapes(groups[i], fixed[i], cap, pallet, rng))

    @lru_cache(maxsize=96)
    def variants(i, quantities):
        stock = Counter(dict(zip(types[i], quantities)))
        if not dynamic[i]:
            return [(shape, stock - fixed[i]) for shape in static_shapes(i)]
        return shapes(groups[i], stock, cap, pallet, rng)

    @lru_cache(maxsize=256)
    def unreachable(used, stock):
        missing = Counter(dict(stock))
        candidates = [i for i in range(len(groups)) if i not in used and not fixed[i] - missing]
        return sum(max(0, count - sum(fixed[i][name] for i in candidates))
                   for name, count in stock if not any(name in dynamic[i] for i in candidates))

    total = sum(requested.values())
    depth_limit = min(len(groups), total)
    beam = [GroupLayout([], Counter(requested))]
    best_missing = total
    finalists = {}
    repair_candidates = {}
    def record(candidate, identity, left):
        nonlocal best_missing, finalists
        if left < best_missing:
            best_missing = left
            finalists = {n: bucket for n, bucket in finalists.items() if n == left}
        if left == best_missing:
            bucket = finalists.setdefault(left, {})
            if identity not in bucket or candidate.shape_score > bucket[identity].shape_score:
                bucket[identity] = candidate
            if len(bucket) > 72:
                ordered = sorted(bucket.items(), key=lambda entry: (-entry[1].deck_area, -entry[1].shape_score))
                per_recipe = Counter()
                keep = []
                for key, item in ordered:
                    recipe = key[0]
                    if per_recipe[recipe] < 4:
                        keep.append((key, item))
                        per_recipe[recipe] += 1
                finalists[left] = dict(keep[:48])

    recent_group_counts = Counter(name for recipe, _ in recent for name in set(recipe))
    first_full = None
    deadline = monotonic() + SEARCH_SECONDS
    out_of_time = False
    for depth in range(depth_limit):
        expanded = []
        visited_scores = {}
        for layout in beam:
            yield depth, depth_limit
            stock = layout.missing
            remaining = sum(stock.values())
            choices = [i for i in range(len(groups)) if i not in layout.used and not fixed[i] - stock
                       and (fixed[i] or any(stock[name] for name in dynamic[i]))]
            choices.sort(key=lambda i: min(1., sum(fixed[i].values()) / max(1, remaining))
                         + .25 * spread[i] / (pallet[0] * pallet[1]) + rng.uniform(0, .65), reverse=True)
            if len(choices) > 8:
                alternatives = sorted(choices[5:], key=lambda i: recent_group_counts[names[i]] + rng.random() * 3)
                choices = choices[:5] + alternatives[:3]
            surface = Surface(layout.boxes, pallet, layout.visibility)
            for i in choices:
                quantities = tuple(stock[name] for name in types[i])
                options = variants(i, quantities)
                other_stock = Counter({name: stock[name] for name in stock.keys() - set(types[i])})
                for template, unused in options:
                    missing = unused + other_stock
                    left = sum(missing.values())
                    origin = groups[i].get("origin")
                    for shape, point, moved, visibility in surface.group_placements(template, pallet, cap, rng, origin):
                        candidate = extend_layout(layout, i, template, shape, point, moved, visibility, missing,
                                                  origin, pallet, cap)
                        # Keep partitions distinct when different groups happen to produce identical geometry.
                        positions = tuple(sorted(zip(candidate.used, (piece[2] for piece in candidate.sections))))
                        key = (frozenset(candidate.used), candidate.signature, positions)
                        score, loss = candidate.shape_score, candidate.label_loss
                        if score <= visited_scores.get(key, float("-inf")):
                            continue
                        visited_scores[key] = score
                        if not loss:
                            record(candidate, key, left)
                        elif left < best_missing:
                            repair_rank = (left, loss, -score)
                            previous = repair_candidates.get(key[0])
                            if previous is None or repair_rank < previous[0]:
                                repair_candidates[key[0]] = (repair_rank, candidate)
                            if len(repair_candidates) > 24:
                                worst = max(repair_candidates, key=lambda recipe: repair_candidates[recipe][0])
                                del repair_candidates[worst]
                        if missing:
                            expanded.append(candidate)
                yield depth, depth_limit
                # Let short searches complete at least two passes so a single
                # slow candidate cannot consume the entire search.
                if depth and monotonic() >= deadline:
                    out_of_time = True
                    break
            if out_of_time:
                break
        if out_of_time:
            break
        if not best_missing:
            if first_full is None:
                first_full = depth
            elif depth - first_full >= 2:
                break
        if not expanded:
            break
        expanded.sort(key=lambda item: (
            sum(item.missing.values()) + 1.15 * unreachable(frozenset(item.used), tuple(sorted(item.missing.items()))) + 3 * item.label_loss - 2 * item.shape_score + rng.uniform(0, 1.5)
        ))
        beam, deferred, seen = [], [], set()
        diversity = Counter()
        for candidate in expanded:
            recipe = frozenset(candidate.used)
            key = (recipe, candidate.signature)
            if key in seen:
                continue
            seen.add(key)
            entry = (recipe, tuple(sorted(candidate.missing.items())))
            if diversity[entry] >= 1:
                deferred.append(candidate)
                continue
            diversity[entry] += 1
            beam.append(candidate)
        main, alternatives = beam[:BEAM_WIDTH - 2], beam[BEAM_WIDTH - 2:]
        # Keep some less efficient routes alive long enough to finish a layout.
        weights = [1 / (1 + sum(recent_group_counts[names[i]] for i in item.used)) for item in alternatives]
        for _ in range(min(2, len(alternatives))):
            index = rng.choices(range(len(alternatives)), weights=weights, k=1)[0]
            main.append(alternatives.pop(index))
            weights.pop(index)
        beam = main + deferred[:BEAM_WIDTH - len(main)]
    for (left, _, _), candidate in sorted(repair_candidates.values(), key=lambda item: item[0])[:6]:
        if left >= best_missing:
            break
        repaired = refine_reflections(candidate, pallet, cap)
        if not repaired.label_loss:
            identity = (frozenset(repaired.used), repaired.signature)
            record(repaired, identity, left)
    best = list(finalists.get(best_missing, {}).values())
    if best_missing:
        gap_deadline = monotonic() + GAP_SEARCH_SECONDS
        # Try several geometries. The first is the current best and remains a fallback.
        seeds = sorted(best, key=lambda item: (-item.deck_area, -item.shape_score))[:4]
        for seed in seeds or [GroupLayout([], Counter(requested))]:
            layout = seed
            while layout.missing and monotonic() < gap_deadline:
                surface = Surface(layout.boxes, pallet, layout.visibility)
                stock = layout.missing
                additions = []
                for i in range(len(groups)):
                    if i in layout.used or fixed[i] - stock or monotonic() >= gap_deadline:
                        continue
                    if not fixed[i] and not any(stock[name] for name in dynamic[i]):
                        continue
                    options = variants(i, tuple(stock[name] for name in types[i]))
                    other = Counter({name: stock[name] for name in stock.keys() - set(types[i])})
                    for template, unused in sorted(options, key=lambda option: -len(option[0].boxes)):
                        missing = unused + other
                        shape_deadline = min(gap_deadline, monotonic() + .2)
                        for shape, point, moved, visibility in surface.gap_placements(template, pallet, cap, shape_deadline):
                            additions.append(extend_layout(layout, i, template, shape, point, moved, visibility, missing,
                                                           groups[i].get("origin"), pallet, cap))
                        if monotonic() >= gap_deadline:
                            break
                    yield depth_limit - 1, depth_limit
                if not additions:
                    break
                layout = min(additions, key=lambda item: (item.missing.total(), -item.deck_area, -item.shape_score))
                record(layout, (frozenset(layout.used), layout.signature), layout.missing.total())
            if not best_missing:
                break
        best = list(finalists.get(best_missing, {}).values())
    if not best:
        return None
    greatest_coverage = max(item.deck_area for item in best)
    best = [item for item in best if item.deck_area == greatest_coverage]
    return refine_reflections(choose_layout(best, names, rng, recent, slack=.9), pallet, cap)
