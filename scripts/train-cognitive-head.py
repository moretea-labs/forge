"""Stateless pairwise residual head. Never reads a Forge database or deserializes objects."""
import json
import math
import sys

import torch


def train(batch):
    if batch["schema"] != "cognitive-overlap-v1" or not 1 <= len(batch["pairs"]) <= 4096:
        raise ValueError("invalid training schema or batch size")
    device = batch["device"]
    if device not in ("cuda", "cpu", "mps"):
        raise ValueError("unsupported device")
    if device == "cuda" and torch.cuda.mem_get_info()[0] < 512 * 1024**2:
        raise RuntimeError("insufficient free GPU memory")
    torch.set_num_threads(1)
    pairs = torch.tensor(batch["pairs"], dtype=torch.float32, device=device)
    weights = torch.tensor(batch["initial"], dtype=torch.float32, device=device, requires_grad=True)
    if pairs.shape != (len(pairs), 2, 6) or weights.shape != (6,):
        raise ValueError("incompatible dimensions")
    if not ((pairs >= 0) & (pairs <= 1)).all() or not (weights.abs() <= 2).all():
        raise ValueError("invalid features or weights")
    # Optional frozen multilingual teacher margins modulate strength, never create labels.
    margins = torch.tensor(batch.get("margins", [0.] * len(pairs)), device=device, dtype=torch.float32)
    if margins.shape != (len(pairs),) or not (margins.abs() <= 2).all():
        raise ValueError("invalid margins")

    def objective():
        pos, neg = (0.25 * (pairs @ weights).tanh()).unbind(1)
        return (torch.nn.functional.softplus(neg - pos) * (1 + 0.25 * margins)).mean()

    before = objective().item()
    for _ in range(64):
        loss = objective() + 0.001 * weights.square().sum()
        grad, = torch.autograd.grad(loss, weights)
        with torch.no_grad():
            weights.sub_(grad * 0.5).clamp_(-2, 2)
    after = objective().item()
    if not math.isfinite(after) or after >= before:
        raise ValueError("no optimization gain")
    return dict(schema=batch["schema"], weights=weights.tolist(), before=before, after=after,
                device=torch.cuda.get_device_name() if device == "cuda" else device)


if __name__ == "__main__":
    print(json.dumps(train(json.loads(sys.stdin.buffer.read(2**20 + 1))), allow_nan=False))

