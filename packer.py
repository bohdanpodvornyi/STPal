"""Integer-grid box geometry and supported, multistart packing.

All lengths are in centimetres. Boxes use minimum corners and half-open
intervals; face contact is allowed and only positive-volume overlap collides.
"""
from collections import Counter
from itertools import combinations, product
from math import inf
import random

import numpy as np


NORMALS = {
    "LEFT": (-1, 0, 0), "RIGHT": (1, 0, 0),
    "FRONT": (0, -1, 0), "BACK": (0, 1, 0),
    "BOTTOM": (0, 0, -1), "TOP": (0, 0, 1),
}
NORMAL_NAMES = {vector: name for name, vector in NORMALS.items()}
ZONES = ("front_left", "front_right", "back", "any")
SNAP_DISTANCE = 4


def upper(box):
    x, y, z = box["corner_pos"]
    width, length, height = box["dims"]
    return x + width, y + length, z + height


def intersects(a, b, axes=(0, 1, 2)):
    a_end, b_end = upper(a), upper(b)
    return all(
        a["corner_pos"][i] < b_end[i] and b["corner_pos"][i] < a_end[i]
        for i in axes
    )


def overlapping_ids(boxes):
    return {box["id"] for a, b in combinations(boxes, 2) if intersects(a, b)
            for box in (a, b)}


def default_normal(rule, position, dims, width):
    name = rule.get("default_normal", "FRONT")
    if name == "OUTER_X":
        return "LEFT" if 2 * position[0] + dims[0] < width else "RIGHT"
    return name


def rotate(dims, normal, axis, sign):
    """Apply a right-handed quarter turn to the label normal and the box."""
    j, k = (axis + 1) % 3, (axis + 2) % 3
    lengths = list(dims)
    lengths[j], lengths[k] = lengths[k], lengths[j]
    vector = list(NORMALS[normal])
    vector[j], vector[k] = -sign * vector[k], sign * vector[j]
    return tuple(lengths), NORMAL_NAMES[tuple(vector)]


def orientations(rule, full=False):
    """Pairs retain both the physical dimensions and the rotated label face."""
    initial = (tuple(rule["dims"]), rule["default_normal"])
    if initial[1] == "OUTER_X":
        initial = (initial[0], "LEFT") if full else initial
    if not full:
        if initial[1] == "OUTER_X":
            return list(dict.fromkeys([(initial[0], "OUTER_X"),
                                       ((initial[0][1], initial[0][0], initial[0][2]), "OUTER_X")]))
        result = [initial]
        for _ in range(3):
            result.append(rotate(*result[-1], 2, 1))
        return list(dict.fromkeys(result))
    result = [initial]
    visited = {initial}
    for state in result:
        for axis in range(3):
            turned = rotate(*state, axis, 1)
            if turned not in visited:
                visited.add(turned)
                result.append(turned)
    return result


def constrain_axis(value, axis, size, pallet):
    if axis == 2:
        return max(0, value)
    low, high = sorted((0, pallet[axis] - size))
    return max(low, min(high, value))


def snap_position(box, raw, axes, boxes, pallet, options):
    """Find magnetic targets in Python, keeping inactive axes unchanged."""
    dims = box["dims"]
    position = list(box["corner_pos"])
    guides = []
    for axis in axes:
        value = constrain_axis(raw[axis], axis, dims[axis], pallet)
        candidates = []
        if options["boundary"]:
            candidates.append((0, 0, 0))
            if axis != 2:
                candidates.append((pallet[axis] - dims[axis], 0, pallet[axis]))
        trial = dict(box, corner_pos=tuple(raw))
        cross_axes = tuple(i for i in range(3) if i != axis)
        for other in boxes:
            if other["id"] == box["id"]:
                continue
            start, end = other["corner_pos"], upper(other)
            near = all(max(start[i] - (raw[i] + dims[i]), raw[i] - end[i]) <= SNAP_DISTANCE
                       for i in cross_axes)
            if options["face"] and near:
                candidates.extend(((end[axis], 1, end[axis]),
                                   (start[axis] - dims[axis], 1, start[axis])))
            if axis == 2 and options["column"] and intersects(trial, other, (0, 1)):
                candidates.append((end[2], 0, end[2]))
            if axis < 2:
                if options["column"] and abs(raw[2] - end[2]) <= SNAP_DISTANCE:
                    across = 1 - axis
                    if start[across] - dims[across] < raw[across] < end[across]:
                        candidates.extend(((start[axis], 0, start[axis]),
                                           (end[axis] - dims[axis], 0, end[axis])))
            if options["alignment"] and (near or (axis < 2 and intersects(trial, other, (2,)))):
                candidates.extend(((start[axis], 2, start[axis]),
                                   (end[axis] - dims[axis], 2, end[axis])))
        nearby = [
            (abs(target - value), priority, target, plane)
            for target, priority, plane in candidates
            if abs(target - value) <= SNAP_DISTANCE
            and constrain_axis(target, axis, dims[axis], pallet) == target
        ]
        if nearby:
            _, _, value, plane = min(nearby)
            guides.append((axis, plane))
        position[axis] = round(value) if options["grid"] else value
    return tuple(position), guides


def gravity(boxes, fixed=()):
    """Settle bottom-first; each box stops at its first downward contact."""
    settled = [box for box in boxes if box["id"] in fixed]
    for box in sorted(boxes, key=lambda b: (b["corner_pos"][2], b["id"])):
        if box["id"] in fixed:
            continue
        x, y, z = box["corner_pos"]
        floor = z if any(intersects(box, b) for b in settled) else max(
            (upper(b)[2] for b in settled if upper(b)[2] <= z and intersects(box, b, (0, 1))),
            default=0,
        )
        settled.append(dict(box, corner_pos=(x, y, floor)))
    by_id = {box["id"]: box for box in settled}
    return [by_id[box["id"]] for box in boxes]


def ray_hit(origin, direction, low, high):
    """Ray/AABB intersection by intersecting the three parameter slabs."""
    first, last = -inf, inf
    for start, step, left, right in zip(origin, direction, low, high):
        if abs(step) < 1e-10:
            if start < left or start > right:
                return None
            continue
        a, b = sorted(((left - start) / step, (right - start) / step))
        first, last = max(first, a), min(last, b)
        if last < first:
            return None
    return max(first, 0) if last >= 0 else None


def pick_box(origin, direction, boxes, pallet):
    deck = ray_hit(origin, direction, (0, 0, -pallet[2]), (*pallet[:2], 0))
    hits = [(distance, box["id"]) for box in boxes
            if (distance := ray_hit(origin, direction, box["corner_pos"], upper(box))) is not None
            and (deck is None or distance <= deck + 1e-6)]
    return min(hits)[1] if hits else None


def occluded_ids(boxes, pallet):
    """Trace a 3×3 fan of parallel rays from each label face.

    A blocked center represents a covered center sticker. Secondary face
    checks also detect boxes with no clear escape directions.
    """
    deck = ((0, 0, -pallet[2]), (*pallet[:2], 0))
    bounds = [(box["id"], box["corner_pos"], upper(box)) for box in boxes]

    def face_blocked(box, normal, label=False):
        direction = NORMALS[normal]
        axis = next(i for i, step in enumerate(direction) if step)
        cross = [i for i in range(3) if i != axis]
        lo, dims = box["corner_pos"], box["dims"]
        samples = ((.5, .5), *product((.22, .78), repeat=2),
                   (.22, .5), (.78, .5), (.5, .22), (.5, .78))
        hits = 0
        for index, fractions in enumerate(samples):
            origin = list(lo)
            origin[axis] += (dims[axis] if direction[axis] > 0 else 0) + direction[axis] * .001
            for i, fraction in zip(cross, fractions):
                origin[i] += dims[i] * fraction
            blocked = any(ray_hit(origin, direction, left, right) is not None
                          for identifier, left, right in bounds if identifier != box["id"])
            if not blocked:
                blocked = ray_hit(origin, direction, *deck) is not None
            if label and index == 0 and blocked:
                return True
            if not label and not blocked:
                return False
            hits += blocked
        return hits >= (5 if label else len(samples))

    return {box["id"] for box in boxes
            if face_blocked(box, box["normal"], label=True)
            or all(face_blocked(box, normal) for normal in NORMALS)}


def touching(a, b):
    a_hi, b_hi = upper(a), upper(b)
    return any(
        (a_hi[axis] == b["corner_pos"][axis] or b_hi[axis] == a["corner_pos"][axis])
        and intersects(a, b, tuple(i for i in range(3) if i != axis))
        for axis in (0, 1)
    )


def supports(a, b):
    """Whether a is directly below and in contact with b."""
    return upper(a)[2] == b["corner_pos"][2] and intersects(a, b, (0, 1))


def column_aligned(a, b):
    return all(
        a["corner_pos"][i] == b["corner_pos"][i] or upper(a)[i] == upper(b)[i]
        for i in (0, 1)
    )


def window_sum(mask, dx, dy):
    integral = np.pad(mask, ((1, 0), (1, 0))).cumsum(0).cumsum(1)
    return integral[dx:, dy:] - integral[:-dx, dy:] - integral[dx:, :-dy] + integral[:-dx, :-dy]


def candidates(surface, name, rule, max_height, rng, chaos, learner, prefer_perimeter):
    """Search all grid origins using summed-area tables over the height map.

    At least 60% of the footprint must be supported. The remaining area
    may bridge gaps. The same geometric constraints apply to both engines.
    """
    width, length = surface.shape
    levels = np.unique(surface)
    target = {"front_left": (.24, .20), "front_right": (.76, .20),
              "back": (.50, .79), "any": (.50, .50)}[rule["default_zone"]]
    shortlist = []
    coverage_cache = {}
    for dims, facing in orientations(rule, full=learner is not None):
        dx, dy, dz = dims
        if dx > width or dy > length:
            continue
        for level in levels:
            z = int(level)
            if z + dz > max_height:
                break
            key = (dx, dy, z)
            if key not in coverage_cache:
                clear = window_sum(surface > z, dx, dy) == 0
                support = window_sum(surface == z, dx, dy) / (dx * dy)
                xs, ys = np.nonzero(clear & (support >= .60))
                coverage_cache[key] = xs, ys, support[xs, ys]
            xs, ys, coverage = coverage_cache[key]
            if not len(xs):
                continue
            cx = (xs + dx / 2) / width
            cy = (ys + dy / 2) / length
            clearance = np.minimum(xs, width - dx - xs) + np.minimum(ys, length - dy - ys)
            stable = coverage * 2.2
            if prefer_perimeter:
                stable -= clearance / (width + length)
            cost = 2.7 * np.abs(cx - target[0]) + 3.2 * np.abs(cy - target[1])
            score = stable - cost - 1.65 * (z + dz) / max_height
            if facing not in ("OUTER_X", rule["default_normal"]):
                score -= .14
            if learner:
                score = .25 * score + learner.spatial_scores(name, dims, facing, cx, cy, z, max_height)
            if chaos:
                score = score + rng.uniform(-chaos, chaos, len(score))
            limit = min(12, len(score))
            indices = np.argpartition(score, len(score) - limit)[-limit:]
            for i in indices:
                pos = (int(xs[i]), int(ys[i]), z)
                normal = default_normal(rule, pos, dims, width) if facing == "OUTER_X" else facing
                shortlist.append((float(score[i]), {
                    "type": name, "dims": dims, "corner_pos": pos, "normal": normal,
                }))
    shortlist.sort(key=lambda item: item[0], reverse=True)
    return shortlist[:96]


def packing_steps(spec, requested, max_height, chaos, seed, learner=None, *,
                  prefer_perimeter=True, prefer_columns=True, attempts=4):
    """Yield progress so the browser can paint between search steps."""
    width, length, _ = spec["pallet_dims"]
    rules = spec["boxes"]
    baseline = sorted((name for name, count in requested.items() for _ in range(count)),
                      key=lambda name: -rules[name]["dims"][0] * rules[name]["dims"][1])
    rng = np.random.default_rng(seed)
    randomizer = random.Random(seed)
    best, quality = [], -inf
    for attempt in range(attempts):
        order = list(baseline)
        if attempt:
            rank = {name: index for index, name in enumerate(dict.fromkeys(order))}
            order.sort(key=lambda name: randomizer.random() + rank[name] / max(1, len(rank)) * .7)
        surface = np.zeros((width, length), dtype=np.int32)
        packed = []
        total_score = 0
        for index, name in enumerate(order):
            options = candidates(surface, name, rules[name], max_height, rng, chaos, learner, prefer_perimeter)
            if options:
                def score(item):
                    value, candidate = item
                    below = [box for box in packed if supports(box, candidate)] if learner or prefer_columns else ()
                    if prefer_columns:
                        value += .3 * any(column_aligned(box, candidate) for box in below)
                    if learner:
                        neighbors = [box for box in packed if touching(box, candidate)]
                        value += learner.context_score(candidate, below, neighbors)
                    return value

                choice = max(options, key=score)
                total_score += score(choice)
                box = dict(choice[1], id=len(packed) + 1)
                x, y, z = box["corner_pos"]
                dx, dy, dz = box["dims"]
                surface[x:x + dx, y:y + dy] = z + dz
                packed.append(box)
            yield (attempt * len(order) + index + 1, attempts * len(order))
        if (len(packed), total_score) > (len(best), quality):
            best, quality = packed, total_score
        if len(packed) == len(order) and learner is None:
            break
    return best, Counter(requested) - Counter(box["type"] for box in best)
