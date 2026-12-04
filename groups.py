"""Reusable pallet layouts and stock-driven expansion of spawner markers."""
from collections import Counter
from math import gcd
from random import Random

from packer import NORMALS, NORMAL_NAMES, intersects, rotate, upper


SPAWNER = "spawner"
OVERFLOW = "overflow"
SUBSTITUTE = "substitute"
MARKERS = (SPAWNER, OVERFLOW, SUBSTITUTE)


def solid_counts(boxes):
    return Counter(box["type"] for box in boxes if box.get("kind") not in MARKERS)


def translated(box, delta):
    x, y, z = box["corner_pos"]
    dx, dy, dz = delta
    return dict(box, corner_pos=(x + dx, y + dy, z + dz))


def bounds(boxes):
    if not boxes:
        raise ValueError("A bounding box needs at least one parcel.")
    positions = [box["corner_pos"] for box in boxes]
    ends = [upper(box) for box in boxes]
    return tuple(map(min, zip(*positions))), tuple(map(max, zip(*ends)))


def normalized(boxes):
    low, _ = bounds([box for box in boxes if box.get("kind") != SUBSTITUTE])
    return [translated(box, tuple(-value for value in low)) for box in boxes]


def quarter_turn(box, axis, pivot, sign=1):
    """Turn a box around a shared integer pivot, retaining orthogonal corners."""
    j, k = (axis + 1) % 3, (axis + 2) % 3
    position = list(box["corner_pos"])
    end = upper(box)
    if sign == 1:
        position[j], position[k] = pivot[j] + pivot[k] - end[k], pivot[k] + position[j] - pivot[j]
    else:
        position[j], position[k] = pivot[j] + position[k] - pivot[k], pivot[k] + pivot[j] - end[j]
    dims, normal = rotate(box["dims"], box["normal"], axis, sign)
    result = dict(box, corner_pos=tuple(position), dims=dims, normal=normal, explicit_normal=True)
    if box.get("kind") == OVERFLOW:
        _, result["direction"] = rotate(box["dims"], box["direction"], axis, sign)
    return result


def mirrored(boxes, pallet, axis):
    """Reflect parcel extents and their face directions about the pallet center."""
    def face(normal):
        sign = NORMALS[normal]
        return NORMAL_NAMES[tuple(-step if i == axis else step for i, step in enumerate(sign))]

    result = []
    for box in boxes:
        position = list(box["corner_pos"])
        position[axis] = pallet[axis] - upper(box)[axis]
        reflected = dict(box, corner_pos=tuple(position), normal=face(box["normal"]), explicit_normal=True)
        if box.get("kind") == OVERFLOW:
            reflected["direction"] = face(box["direction"])
        result.append(reflected)
    return result



def adjacent(a, b):
    a_end, b_end = upper(a), upper(b)
    return any(
        (a_end[axis] == b["corner_pos"][axis] or b_end[axis] == a["corner_pos"][axis])
        and intersects(a, b, (1 - axis,)) for axis in (0, 1)
    )


def legacy_batches(layer):
    """Recover the implicit links used by saved templates before explicit pairing."""
    pending = list(layer)
    while pending:
        batch = [pending.pop(0)]
        for marker in batch:
            neighbors = [other for other in pending if other["type"] == marker["type"]
                         and other["multiple"] == marker["multiple"] and adjacent(marker, other)]
            for other in neighbors:
                pending.remove(other)
            batch.extend(neighbors)
        yield sorted(batch, key=lambda box: (box["corner_pos"][1], box["corner_pos"][0], box["id"]))


def batch_members(boxes):
    batches = {}
    for box in boxes:
        if box.get("kind") == SPAWNER:
            batches.setdefault(box.get("batch", box["id"]), []).append(box)
    return batches


def substitute_key(marker):
    """Cluster identifiers are local to a primary batch."""
    if "cluster" in marker:
        return marker["batch"], marker["cluster"]
    return marker["batch"], ("single", marker["id"])


def substitute_clusters(markers):
    clusters = {}
    for marker in markers:
        clusters.setdefault(substitute_key(marker), []).append(marker)
    return list(clusters.values())


def validate_substitute_clusters(boxes):
    markers = [box for box in boxes if box.get("kind") == SUBSTITUTE]
    for cluster in substitute_clusters(markers):
        if len(cluster) < 2:
            continue
        if any(intersects(a, b) for i, a in enumerate(cluster) for b in cluster[:i]):
            raise ValueError("Linked substitute spawners overlap. Move them apart before linking or calculating.")
        if len({(box["multiple"], box["limit"], box["chance"], box.get("min_layers", 1))
                for box in cluster}) != 1:
            raise ValueError("Linked substitute spawners need shared batch settings.")


def align_substitute(marker, members):
    """Anchor the preview at the center of the linked spawners."""
    low, high = bounds(members)
    point = (*((low[i] + high[i] - marker["dims"][i]) // 2 for i in (0, 1)), low[2])
    return dict(marker, corner_pos=point)


def template_intersects(a, b):
    """Substitutions may overlap the primary template and other alternatives."""
    if a.get("kind") == SUBSTITUTE or b.get("kind") == SUBSTITUTE:
        return (a.get("kind") == b.get("kind") == SUBSTITUTE and substitute_key(a) == substitute_key(b)
                and intersects(a, b))
    return intersects(a, b)


def template_overlaps(boxes):
    return {box["id"] for i, a in enumerate(boxes) for b in boxes[:i]
            if template_intersects(a, b) for box in (a, b)}


def physical_parcel(marker):
    return {key: marker[key] for key in ("id", "type", "dims", "corner_pos", "normal", "explicit_normal")
            if key in marker}


def ensure_overflows(boxes, pallet, *, migrate=False):
    """Keep one editable overflow marker for each constrained batch."""
    links = {}
    if migrate:
        old = [box for box in boxes if box.get("kind") == SPAWNER and "batch" not in box]
        for z in {box["corner_pos"][2] for box in old}:
            for batch in legacy_batches(box for box in old if box["corner_pos"][2] == z):
                links.update((box["id"], batch[0]["id"]) for box in batch)
    boxes = [dict(box, batch=links.get(box["id"], box.get("batch", box["id"])))
             if box.get("kind") == SPAWNER else box for box in boxes]
    if migrate:
        limits = {}
        for key, members in batch_members(boxes).items():
            modern = next((box for box in members if not box.get("legacy_limit")), None)
            if modern is not None:
                limits[key] = modern["limit"]
            else:
                values = [box["limit"] for box in members]
                limits[key] = None if None in values else min(2 ** 53 - 1, sum(values))
        for box in boxes:
            if box.get("kind") == SPAWNER:
                box["limit"] = limits[box["batch"]]
                box.pop("legacy_limit", None)
    members = batch_members(boxes)
    required = {key: group for key, group in members.items()
                if len(group) > 1 or group[0]["multiple"] > 1 or group[0]["limit"] is not None}
    occupied = {box["id"] for box in boxes} | set(required)
    seen = set()
    result = []
    for box in boxes:
        if box.get("kind") == SUBSTITUTE:
            key = box["batch"]
            if key not in members:
                continue
            if box.get("auto_position", True) and "cluster" not in box:
                box = align_substitute(box, members[key])
        if box.get("kind") == OVERFLOW:
            key = box["batch"]
            if key not in required or key in seen or box["type"] != required[key][0]["type"]:
                continue
            seen.add(key)
        result.append(box)
    available_id = max(0, max(occupied, default=0)) + 1
    for key, members in required.items():
        if key in seen:
            continue
        while available_id in occupied or available_id >= 2 ** 53:
            available_id = 1 if available_id >= 2 ** 53 else available_id + 1
        base = members[0]
        marker = {field: base[field] for field in ("type", "dims", "normal")}
        marker.update(id=available_id, kind=OVERFLOW, batch=key, direction="TOP", explicit_normal=True)
        shifts = [(base["dims"][0], 0, 0), (0, base["dims"][1], 0),
                  (-base["dims"][0], 0, 0), (0, -base["dims"][1], 0)]
        for delta in shifts:
            point = tuple(a + b for a, b in zip(base["corner_pos"], delta))
            candidate = dict(marker, corner_pos=point)
            if all(0 <= point[i] and upper(candidate)[i] <= pallet[i] for i in (0, 1)) and not any(
                template_intersects(candidate, other) for other in result
            ) and sufficiently_supported(candidate, [item for item in result if item.get("kind") != SUBSTITUTE]):
                break
        else:
            x, y, _ = base["corner_pos"]
            top = max((upper(box)[2] for box in result
                       if box.get("kind") != SUBSTITUTE and intersects(base, box, (0, 1))), default=0)
            candidate = dict(marker, corner_pos=(x, y, top))
        result.append(candidate)
        occupied.add(available_id)
        available_id += 1
    return result


class SpawnBatch:
    def __init__(self, markers, bases, budgets, substitutes):
        self.markers = sorted(markers, key=lambda box: (*box["corner_pos"][1::-1], box["id"]))
        first = self.markers[0]
        self.key = first.get("batch", first["id"])
        self.name, self.multiple, self.limit = (first[field] for field in ("type", "multiple", "limit"))
        self.priority = max(box.get("priority", 0) for box in self.markers)
        self.ends = {box["id"]: bases[box["id"]] for box in self.markers}
        self.placed = Counter()
        self.budgets = budgets
        self.substitutes = [cluster for cluster in substitute_clusters(substitutes) if cluster[0]["chance"]]
        self.blocked = set()
        self.total = 0

    def space(self, marker):
        if marker["id"] in self.blocked:
            return 0
        return max(0, (self.budgets[marker["id"]] - self.top(marker)) // marker["dims"][2])

    def units(self, stock):
        space = sum(self.space(marker) for marker in self.markers)
        if self.limit is not None:
            space = min(space, self.limit - self.total)
        return min(stock[self.name], space) // self.multiple

    def top(self, marker):
        return self.ends[marker["id"]]

    def spawn(self, units, result, stock):
        count = units * self.multiple
        for _ in range(count):
            marker = min((box for box in self.markers if self.space(box)),
                         key=lambda box: (self.top(box) + box["dims"][2], self.placed[box["id"]],
                                          -box.get("priority", 0)))
            key = marker["id"]
            result.append(translated(physical_parcel(marker), (0, 0, self.top(marker) - marker["corner_pos"][2])))
            self.placed[key] += 1
            self.ends[key] += marker["dims"][2]
        self.total += count
        stock[self.name] -= count

    def try_substitute(self, result, stock, rng, pallet, movable, reserved, attached):
        for cluster in self.substitutes:
            first = cluster[0]
            key = first["id"]
            layer_units = first["multiple"] // gcd(first["multiple"], len(cluster))
            min_layers = first.get("min_layers", 1)
            layers = ((min_layers + layer_units - 1) // layer_units) * layer_units
            usage = Counter(box["type"] for box in cluster)
            usage = Counter({name: count * layers for name, count in usage.items()})
            total = len(cluster) * layers
            if usage - stock or (first["limit"] is not None and self.placed[key] + total > first["limit"]):
                continue
            if first["chance"] < 100 and rng.randrange(100) >= first["chance"]:
                continue
            if self.place_substitution(cluster, layers, result, pallet, movable, reserved, attached):
                self.placed[key] += total
                stock.subtract(usage)
                return

    def place_substitution(self, cluster, layers, result, pallet, movable, reserved, attached):
        low, high = bounds(cluster)
        pitch = high[2] - low[2]
        marker = cluster[0]
        automatic = len(cluster) == 1 and marker.get("auto_position", True) and "cluster" not in marker
        levels = sorted({self.top(host) for host in self.markers if self.placed[host["id"]]}, reverse=True)
        for start in levels:
            positions = [low[:2]]
            if automatic:
                width, length = marker["dims"][:2]
                tops = [host for host in self.markers if self.top(host) == start and self.placed[host["id"]]]
                base, end = bounds(tops)
                center = ((base[0] + end[0] - width) // 2, (base[1] + end[1] - length) // 2)
                axes = [{center[i], *(host["corner_pos"][i] for host in tops),
                         *(upper(host)[i] - marker["dims"][i] for host in tops)} for i in (0, 1)]
                if not movable:
                    axes = [{min(max(0, v), pallet[i] - marker["dims"][i]) for v in axis}
                            for i, axis in enumerate(axes)]
                positions = sorted(((x, y) for x in axes[0] for y in axes[1]),
                                   key=lambda p: (sum(abs(p[i] - center[i]) for i in (0, 1)), p))
            for x, y in positions:
                parcels = [translated(physical_parcel(box), (x - low[0], y - low[1], start - low[2] + layer * pitch))
                           for layer in range(layers) for box in cluster]
                parcels.sort(key=lambda box: box["corner_pos"][2])
                ends = {}
                for host in self.markers:
                    covering = [upper(box)[2] for box in parcels if intersects(box, host, (0, 1))]
                    if covering:
                        ends[host["id"]] = max(covering)
                if not ends or any(self.top(host) != start or not self.placed[host["id"]]
                                   or ends[host["id"]] > self.budgets[host["id"]]
                                   for host in self.markers if host["id"] in ends):
                    continue
                minimum, maximum = bounds([*result, *parcels] if movable else parcels)
                if movable:
                    if any(maximum[i] - minimum[i] > pallet[i] for i in (0, 1)):
                        continue
                elif any(minimum[i] < 0 or maximum[i] > pallet[i] for i in (0, 1)):
                    continue
                if any(intersects(box, other, (0, 1)) for box in parcels for other in reserved):
                    continue
                supported = list(result)
                for box in parcels:
                    if any(intersects(box, other) for other in supported) or not sufficiently_supported(box, supported):
                        break
                    supported.append(box)
                else:
                    blocked = {host["id"] for host in self.markers if host["id"] in ends and not sufficiently_supported(
                        dict(host, corner_pos=(*host["corner_pos"][:2], ends[host["id"]])), parcels
                    )}
                    if blocked & attached:
                        continue
                    self.blocked.update(blocked)
                    self.ends.update(ends)
                    result.extend(parcels)
                    return True
        return False


def spawn_order(jobs):
    """Reorder jobs within a parcel type without changing the order of types."""
    by_type = {}
    for job in jobs:
        by_type.setdefault(job.name, []).append(job)
    ranked = {name: iter(sorted(option, key=lambda job: -job.priority)) for name, option in by_type.items()}
    return [next(ranked[job.name]) for job in jobs]


def resolve_template(template, requested, cap, pallet, *, movable=False, rng=None):
    """Replace markers with physical parcels and lift their attached upper layout.

    Fixed boxes reserve stock first. Linked columns aim for the same top height.
    Substitutes can run only between complete primary batches. Overflow anchors
    run after the regular spawners.
    """
    fixed = solid_counts(template)
    stock = Counter(requested)
    if fixed - stock:
        return None, stock
    stock.subtract(fixed)
    result, tops, overflow_bases, priority = [], {}, {}, []
    budgets = height_budget(template, cap)
    batches = batch_members(template)
    alternate = {}
    for marker in template:
        if marker.get("kind") == SUBSTITUTE:
            alternate.setdefault(marker["batch"], []).append(marker)
    if alternate:
        validate_substitute_clusters(template)
    if rng is None and alternate:
        rng = Random()
    for members in batches.values():
        if len({(box["type"], box["corner_pos"][2], box["multiple"], box["limit"]) for box in members}) > 1:
            raise ValueError("Linked spawners must share a parcel type, height, multiple and limit.")
    ordered = sorted((box for box in template if box.get("kind") != SUBSTITUTE),
                     key=lambda box: (box["corner_pos"][2], box["id"]))
    layers = sorted({box["corner_pos"][2] for box in ordered})
    for level in layers:
        layer = [box for box in ordered if box["corner_pos"][2] == level]
        base = {}
        for box in layer:
            base[box["id"]] = max(
                (tops[other["id"]] for other in ordered if other["id"] in tops and upper(other)[2] == level
                 and intersects(box, other, (0, 1))), default=level
            )
            if box.get("kind") == OVERFLOW:
                overflow_bases[box["batch"]] = translated(box, (0, 0, base[box["id"]] - level))
            elif box.get("kind") != SPAWNER:
                bottom = base[box["id"]]
                moved = translated(box, (0, 0, bottom - level))
                tops[box["id"]] = upper(moved)[2]
                if tops[box["id"]] > cap:
                    return None, Counter(requested)
                result.append(moved)
        keys = list(dict.fromkeys(box.get("batch", box["id"]) for box in layer if box.get("kind") == SPAWNER))
        for job in spawn_order([SpawnBatch(batches[key], base, budgets, alternate.get(key, ())) for key in keys]):
            priority.append(job.key)
            if job.substitutes:
                reserved = [other for other in ordered if other.get("kind") == SPAWNER
                            and other["batch"] != job.key and other["id"] not in tops
                            and other["corner_pos"][2] <= level]
                attached = {host["id"] for host in job.markers if any(
                    other.get("kind") != OVERFLOW and other["corner_pos"][2] == upper(host)[2]
                    and intersects(host, other, (0, 1)) for other in ordered
                )}
                while job.units(stock):
                    job.spawn(1, result, stock)
                    job.try_substitute(result, stock, rng, pallet, movable, reserved, attached)
            else:
                job.spawn(job.units(stock), result, stock)
            for marker in job.markers:
                tops[marker["id"]] = job.top(marker)
    for key in priority:
        if key in overflow_bases:
            fill_overflow(overflow_bases[key], result, stock, cap, pallet, movable)
    return result, +stock


def fill_overflow(marker, result, stock, cap, pallet, movable):
    name = marker["type"]
    vectors = NORMALS[marker["direction"]]
    axis = next(i for i, step in enumerate(vectors) if step)
    step = vectors[axis] * marker["dims"][axis]
    parcel = physical_parcel(marker)
    origin = marker["corner_pos"]
    if axis == 2:
        levels = range(origin[2], cap if step > 0 else -1, step)
    else:
        levels = range(origin[2], cap, marker["dims"][2])
    for z in levels:
        if not stock[name] or z + marker["dims"][2] > cap:
            break
        point = [origin[0], origin[1], z]
        while stock[name]:
            box = dict(parcel, corner_pos=tuple(point))
            end = upper(box)
            if movable:
                fits = all(max([end[i], *(upper(other)[i] for other in result)])
                           - min([point[i], *(other["corner_pos"][i] for other in result)]) <= pallet[i]
                           for i in (0, 1))
            else:
                fits = all(0 <= point[i] and end[i] <= pallet[i] for i in (0, 1))
            if not fits or any(intersects(box, other) for other in result):
                if axis == 2:
                    return
                break
            if (axis != 2 or step > 0) and not sufficiently_supported(box, result):
                if axis == 2 or point[axis] == origin[axis]:
                    return
                break
            result.append(box)
            stock[name] -= 1
            if axis == 2:
                break
            point[axis] += step


def height_budget(template, cap):
    """Leave room above a growing footprint for its attached template boxes."""
    result = {}
    for marker in template:
        if marker.get("kind") != SPAWNER:
            continue
        top = upper(marker)[2]
        overhead = max((upper(other)[2] - top for other in template
                        if other.get("kind") not in MARKERS and other["corner_pos"][2] >= top
                        and intersects(marker, other, (0, 1))), default=0)
        result[marker["id"]] = cap - overhead
    return result


def sufficiently_supported(box, others):
    low, high = box["corner_pos"], upper(box)
    if low[2] == 0:
        return True
    rectangles = []
    for other in others:
        if upper(other)[2] != low[2] or not intersects(box, other, (0, 1)):
            continue
        start, end = other["corner_pos"], upper(other)
        rectangles.append((max(low[0], start[0]), min(high[0], end[0]),
                           max(low[1], start[1]), min(high[1], end[1])))
    if not rectangles:
        return False
    edges = sorted({x for start, end, _, _ in rectangles for x in (start, end)})
    area = 0
    for left, right in zip(edges, edges[1:]):
        spans = sorted((front, back) for start, end, front, back in rectangles
                       if start <= left and end >= right)
        covered, end = 0, low[1]
        for front, back in spans:
            covered += max(0, back - max(end, front))
            end = max(end, back)
        area += (right - left) * covered
    return 5 * area >= 3 * box["dims"][0] * box["dims"][1]


def placements(template, existing, pallet, cap=None, *, desired=(0, 0, 0), force=False, count=1):
    """Yield translations snapped to pallet and parcel edges."""
    physical = [box for box in template if box.get("kind") != SUBSTITUTE]
    low, high = bounds(physical)
    limits = []
    choices = []
    for axis in (0, 1):
        size = high[axis] - low[axis]
        if cap is not None and size > pallet[axis]:
            return
        start, end = sorted((-low[axis], pallet[axis] - high[axis]))
        target = max(start, min(end, desired[axis]))
        limits.append((start, end))
        choices.append({start, end, target, (start + end) // 2})
    if force:
        z = max(-low[2], desired[2])
        if cap is not None and high[2] + z > cap:
            z = -low[2]
            if high[2] + z > cap:
                return
        yield [translated(box, (max(limits[0][0], min(limits[0][1], desired[0])),
                               max(limits[1][0], min(limits[1][1], desired[1])),
                               z)) for box in template]
        return
    for axis, (start, end) in enumerate(limits):
        anchors = {value for box in physical for value in (box["corner_pos"][axis], upper(box)[axis])}
        edges = {value for box in existing for value in (box["corner_pos"][axis], upper(box)[axis])}
        candidates = sorted({edge - anchor for edge in edges for anchor in anchors
                             if start <= edge - anchor <= end}, key=lambda v: (abs(v - desired[axis]), v))
        choices[axis].update(candidates[:20])
    levels = {0, *(upper(box)[2] for box in existing if box.get("kind") != SUBSTITUTE)}
    for level in sorted(levels, key=lambda z: (abs(z - desired[2]), z)):
        delta_z = level - low[2]
        if cap is not None and high[2] + delta_z > cap:
            continue
        xy = sorted(((x, y) for x in choices[0] for y in choices[1]),
                    key=lambda point: (sum(abs(point[i] - desired[i]) for i in (0, 1)), point))
        for x, y in xy:
            moved = [translated(box, (x, y, delta_z)) for box in template]
            if any(template_intersects(box, other) for box in moved for other in existing):
                continue
            combined = [box for box in (*existing, *moved) if box.get("kind") != SUBSTITUTE]
            if any(not sufficiently_supported(box, combined) for box in moved
                   if box.get("kind") != SUBSTITUTE and (cap is not None or box["corner_pos"][2] == level)):
                continue
            yield moved
            count -= 1
            if count == 0:
                return
