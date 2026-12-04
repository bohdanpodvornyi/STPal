"""STPal style model with smoothed empirical distributions in NumPy."""
from collections import Counter, defaultdict

import numpy as np

from packer import column_aligned, supports, touching, upper


class StyleModel:
    """Learn spatial, orientation and context distributions from example loads.

    Laplace smoothing supplies a prior to unseen states. Spatial heatmaps
    blend one neighboring cell in each direction and normalize by type.
    """
    XY, Z = 6, 8

    def __init__(self, examples):
        self.examples = len(examples)
        self.spatial = defaultdict(lambda: np.full((self.XY, self.XY, self.Z), .18))
        self.plan = defaultdict(lambda: np.full((self.XY, self.XY), .24))
        self.profiles = defaultdict(lambda: np.full(self.Z, .30))
        self.ori = defaultdict(Counter)
        self.stacks = defaultdict(Counter)
        self.neighbors = defaultdict(Counter)
        self.alignment = defaultdict(Counter)
        self.height_ratio = defaultdict(list)
        self.quantities = []
        self.max_heights = []

        for example in examples:
            w, l, _ = example["pallet_dims"]
            boxes = example["boxes"]
            height = max((upper(box)[2] for box in boxes), default=1)
            self.max_heights.append(height)
            self.quantities.append(Counter(box["type"] for box in boxes))
            for box in boxes:
                name, dims = box["type"], box["dims"]
                x, y, z = box["corner_pos"]
                i = int(np.clip((x + dims[0] / 2) / w * self.XY, 0, self.XY - 1))
                j = int(np.clip((y + dims[1] / 2) / l * self.XY, 0, self.XY - 1))
                k = min(self.Z - 1, int(z / height * self.Z))
                self.spatial[name][i, j, k] += 1
                self.plan[name][i, j] += 1
                self.profiles[name][k] += 1
                self.height_ratio[name].append(z / height)
                relative_shape = self.shape_key(dims)
                self.ori[name][(relative_shape, box["normal"])] += 1
                underneath = [other for other in boxes if other is not box and supports(other, box)]
                if underneath:
                    for other in underneath:
                        self.stacks[name][other["type"]] += 1
                        self.alignment[name][column_aligned(other, box)] += 1
                else:
                    self.stacks[name]["deck" if z == 0 else "floating"] += 1
                for other in boxes:
                    if other is not box and touching(box, other):
                        self.neighbors[name][other["type"]] += 1

        for distributions in (self.spatial, self.plan, self.profiles):
            for name, histogram in distributions.items():
                smoothed = histogram.copy()
                for axis in range(histogram.ndim):
                    left, right = [slice(None)] * histogram.ndim, [slice(None)] * histogram.ndim
                    left[axis], right[axis] = slice(1, None), slice(None, -1)
                    smoothed[tuple(left)] += .25 * histogram[tuple(right)]
                    smoothed[tuple(right)] += .25 * histogram[tuple(left)]
                distributions[name] = smoothed / smoothed.mean()

    @staticmethod
    def shape_key(dims):
        sizes = sorted(set(dims))
        return tuple(sizes.index(size) for size in dims)

    def preferred_counts(self, available):
        return {name: int(np.floor(np.mean([example.get(name, 0) for example in self.quantities]) + .5))
                for name in available}

    def spatial_scores(self, name, dims, normal, cx, cy, z, cap):
        if name not in self.spatial:
            return np.zeros(len(cx))
        expected_height = max(1, min(cap, float(np.median(self.max_heights))))
        x = np.clip((cx * self.XY).astype(int), 0, self.XY - 1)
        y = np.clip((cy * self.XY).astype(int), 0, self.XY - 1)
        height = z / expected_height
        k = min(self.Z - 1, int(height * self.Z))
        votes = self.ori[name]
        orientation = np.log((.35 + votes[(self.shape_key(dims), normal)]) /
                             (.35 + max(votes.values(), default=0)))
        profile_distance = abs(height - float(np.median(self.height_ratio[name])))
        return (.36 * np.log(self.plan[name][x, y])
                + .42 * np.log(self.spatial[name][x, y, k])
                + .23 * np.log(self.profiles[name][k]) + .42 * orientation
                - .25 * profile_distance)

    def context_score(self, box, below, neighbors):
        name = box["type"]

        def affinity(votes, keys):
            if not votes or not keys:
                return 0
            prior = .65
            average = sum(votes.values()) / (len(votes) + 2)
            return float(np.mean([np.log((prior + votes[key]) / (prior + average))
                                  for key in keys]))

        return (.45 * affinity(self.stacks[name], [b["type"] for b in below] or ["deck"])
                + .24 * affinity(self.alignment[name], [column_aligned(b, box) for b in below])
                + .31 * affinity(self.neighbors[name], [b["type"] for b in neighbors]))
