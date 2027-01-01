"""Small models with random weights, saved the way the real ones are.

Their answers mean nothing, but they take the same path from a request to a label.
"""

import json
from pathlib import Path

import onnx
import torch
import transformers as t
from gliner2.configuration import ExtractorConfig
from gliner2.models.boundary import BoundaryExtractorModel
from safetensors.torch import save_file
from tokenizers import Tokenizer, models, pre_tokenizers

from openannotate_ml.falcon import Falcon, Shape
from openannotate_ml.registry import all_models
from openannotate_ml.settings import Settings


def save_all(models_dir: Path) -> None:
    torch.manual_seed(1)
    folders = {name: m.folder(Settings(models_dir=models_dir)) for name, m in all_models().items()}
    sam().save_pretrained(folders["sam2.1-hiera-tiny"])
    for part in detector():
        part.save_pretrained(folders["llmdet-tiny"])
    for part in embedder():
        part.save_pretrained(folders["siglip2-base-patch16-224"])
    for part in whisper():
        part.save_pretrained(folders["whisper-small"])
    for part in listener():
        part.save_pretrained(folders["pe-a-frame-base"])
    animals(folders["birdnet-v3.0"])
    name_finder().save_pretrained(folders["gliner2.5-multi"])
    learner(t.RfDetrForObjectDetection).save_pretrained(folders["rf-detr-nano"])
    learner(t.RfDetrForInstanceSegmentation).save_pretrained(folders["rf-detr-seg-nano"])
    for name in ("pp-doclayout-v4", "paddleocr-vl-1.8"):
        folders[name].mkdir(parents=True)  # tests put others in their place
    sentence_reader(folders["falcon-perception"])
    for name, model in all_models().items():
        for file in model.files:  # the real ones have a few files that these do not need
            if folders[name].exists() and not (folders[name] / file).exists():
                (folders[name] / file).write_text("{}")


def sam() -> t.PreTrainedModel:
    small = {"hidden_size": 128}
    backbone = t.Sam2HieraDetConfig(
        hidden_size=12,
        image_size=[128, 128],
        blocks_per_stage=[1, 1, 1, 1],
        embed_dim_per_stage=[12, 24, 48, 96],
        num_attention_heads_per_stage=[1, 1, 1, 1],
        global_attention_blocks=[],
    )
    vision = t.Sam2VisionConfig(
        backbone_config=backbone,
        backbone_channel_list=[96, 48, 24, 12],
        backbone_feature_sizes=[[32, 32], [16, 16], [8, 8]],
        fpn_hidden_size=128,
    )
    decoder = {**small, "mlp_dim": 32, "num_attention_heads": 4, "iou_head_hidden_dim": 32}
    return t.Sam2VideoModel(
        t.Sam2VideoConfig(
            vision_config=vision,
            prompt_encoder_config={**small, "image_size": 128},
            mask_decoder_config=decoder,
            image_size=128,
            memory_attention_hidden_size=128,
            memory_attention_num_layers=1,
            memory_attention_feed_forward_hidden_size=32,
            memory_attention_rope_feat_sizes=[8, 8],
            memory_encoder_hidden_size=128,
            memory_encoder_output_channels=64,
            mask_downsampler_embed_dim=128,
            memory_fuser_embed_dim=128,
            memory_fuser_intermediate_dim=32,
        )
    )


def detector() -> list:
    words = ["[PAD]", "[UNK]", "[CLS]", "[SEP]", "[MASK]", ".", "cat", "dog", "traffic", "light"]
    tokenizer = t.BertTokenizer(vocab={word: i for i, word in enumerate(words)})
    text = {"model_type": "bert", "hidden_size": 8, "num_hidden_layers": 1}
    text |= {"num_attention_heads": 2, "intermediate_size": 8, "vocab_size": len(words)}
    vision = t.SwinConfig(
        embed_dim=8, depths=[1] * 4, num_heads=[1] * 4, image_size=128, out_indices=[2, 3, 4]
    )
    small = {"d_model": 32, "num_queries": 20, "encoder_layers": 1, "decoder_layers": 2}
    small |= {"encoder_attention_heads": 2, "decoder_attention_heads": 2}
    small |= {"encoder_ffn_dim": 8, "decoder_ffn_dim": 8}
    config = t.MMGroundingDinoConfig(backbone_config=vision, text_config=text, **small)
    return [t.MMGroundingDinoForObjectDetection(config), tokenizer]


def embedder() -> list:
    small = {"hidden_size": 768, "intermediate_size": 8, "num_hidden_layers": 1}
    small |= {"num_attention_heads": 4}
    config = t.SiglipConfig(
        text_config={**small, "vocab_size": 300, "projection_size": 768}
        | {"bos_token_id": 0, "eos_token_id": 0},
        vision_config={**small, "image_size": 32, "patch_size": 16},
    )
    return [t.SiglipModel(config), letters("<pad>")]


def letters(padding: str) -> t.PreTrainedTokenizerFast:
    """Return a tokenizer that knows single letters."""
    alphabet = sorted(pre_tokenizers.ByteLevel.alphabet())
    tokenizer = Tokenizer(models.BPE({c: i for i, c in enumerate([padding, *alphabet])}, []))
    tokenizer.pre_tokenizer = pre_tokenizers.ByteLevel(add_prefix_space=False)
    return t.PreTrainedTokenizerFast(tokenizer_object=tokenizer, pad_token=padding)


def whisper() -> list:
    alphabet = sorted(pre_tokenizers.ByteLevel.alphabet())
    special = ["<|endoftext|>", "<|startoftranscript|>", "<|en|>", "<|de|>", "<|translate|>"]
    special += ["<|transcribe|>", "<|startoflm|>", "<|startofprev|>", "<|nospeech|>"]
    special += ["<|notimestamps|>", *(f"<|{i * 0.02:.2f}|>" for i in range(1501))]
    ids = {word: i for i, word in enumerate([*alphabet, *special])}
    tokenizer = t.WhisperTokenizer(vocab={c: ids[c] for c in alphabet}, merges=[])
    tokenizer.add_special_tokens({"additional_special_tokens": special})
    small = {"d_model": 16, "encoder_layers": 1, "decoder_layers": 1}
    small |= {"encoder_attention_heads": 2, "decoder_attention_heads": 2}
    small |= {"encoder_ffn_dim": 16, "decoder_ffn_dim": 16}
    end = ids["<|endoftext|>"]
    config = t.WhisperConfig(
        vocab_size=len(ids),
        decoder_start_token_id=ids["<|startoftranscript|>"],
        bos_token_id=end,
        eos_token_id=end,
        pad_token_id=end,
        suppress_tokens=[],
        begin_suppress_tokens=[],
        **small,
    )
    model = t.WhisperForConditionalGeneration(config)
    options = {
        "_from_model_config": False,
        "is_multilingual": True,
        "lang_to_id": {"<|en|>": ids["<|en|>"], "<|de|>": ids["<|de|>"]},
        "task_to_id": {"transcribe": ids["<|transcribe|>"], "translate": ids["<|translate|>"]},
        "no_timestamps_token_id": ids["<|notimestamps|>"],
        "prev_sot_token_id": ids["<|startofprev|>"],
        "max_initial_timestamp_index": 50,
        "max_length": 60,
        "alignment_heads": [[0, 0]],  # where the words are looked for in the sound
    }
    for name, value in options.items():
        setattr(model.generation_config, name, value)
    extractor = t.WhisperFeatureExtractor()
    return [model, t.WhisperProcessor(extractor, tokenizer)]


def listener() -> list:
    small = {"hidden_size": 16, "intermediate_size": 16, "num_hidden_layers": 1}
    small |= {"num_attention_heads": 2}
    sound = {"encoder_hidden_size": 4, "hidden_size": 16, "codebook_dim": 8}
    sound |= {"downsampling_ratios": [2, 8, 10, 12], "upsampling_ratios": [12, 10, 8, 2]}
    sound |= {"decoder_hidden_size": 16, "sampling_rate": 48000, "n_codebooks": 1}
    config = t.PeAudioConfig(
        text_config={**small, "model_type": "modernbert", "vocab_size": 300, "pad_token_id": 0},
        audio_config={**small, "num_key_value_heads": 2, "head_dim": 8, "dac_config": sound},
    )
    return [t.PeAudioFrameLevelModel(config), letters("<pad>")]


def animals(folder: Path) -> None:
    """Save a model that is as sure of the blackbird as a window is loud, and never of a robin."""
    make, kinds = onnx.helper, onnx.TensorProto
    parts = [
        make.make_node("Abs", ["input"], ["loud"]),
        make.make_node("ReduceMean", ["loud", "along"], ["mean"], keepdims=1),
        make.make_node("MatMul", ["mean", "of_each"], ["predictions"]),
    ]
    given = [make.make_tensor_value_info("input", kinds.FLOAT, [None, 96000])]
    made = [make.make_tensor_value_info("predictions", kinds.FLOAT, [None, 2])]
    numbers = [
        make.make_tensor("along", kinds.INT64, [1], [1]),
        make.make_tensor("of_each", kinds.FLOAT, [1, 2], [1.0, 0.0]),
    ]
    graph = make.make_graph(parts, "animals", given, made, numbers)
    version = [make.make_opsetid("", 18)]
    folder.mkdir(parents=True)
    model, table = all_models()["birdnet-v3.0"].files
    onnx.save(make.make_model(graph, opset_imports=version, ir_version=9), folder / model)
    (folder / table).write_text(
        "ix,taxon_group,scientific_name,common_name,common_name_en,common_name_de\n"
        "0,Aves,Turdus merula,Common Blackbird,Common Blackbird,Amsel\n"
        "1,Aves,Erithacus rubecula,European Robin,European Robin,Rotkehlchen\n"
    )


def name_finder() -> BoundaryExtractorModel:
    small = {"boundary_dim": 16, "pair_dim": 16, "content_dim": 8, "record_dim": 16}
    small |= {"boundary_attention_heads": 2, "boundary_attention_layers": 1}
    reader = t.DebertaV2Config(
        vocab_size=400,
        hidden_size=16,
        num_hidden_layers=1,
        num_attention_heads=2,
        intermediate_size=16,
        type_vocab_size=0,
        relative_attention=True,
        position_buckets=32,
        pos_att_type=["p2c", "c2p"],
        norm_rel_ebd="layer_norm",
        share_att_key=True,
        position_biased_input=False,
    )
    config = ExtractorConfig("tiny", architecture="boundary", boundary_head=small)
    model = BoundaryExtractorModel(config, encoder_config=reader, tokenizer=letters("[PAD]"))
    return model


def sam3(folder: Path) -> None:
    """Save something like facebook/sam3: a finder and a tracker in one file."""
    torch.manual_seed(1)
    small = {"hidden_size": 128, "num_attention_heads": 2}
    layers = {**small, "intermediate_size": 32, "num_layers": 1}
    backbone = {**small, "model_type": "sam3_vit_model", "image_size": 112, "window_size": 4}
    backbone |= {"intermediate_size": 32, "num_hidden_layers": 2, "global_attn_indexes": [1]}
    vision = {
        "model_type": "sam3_vision_model",
        "backbone_config": {**backbone, "pretrain_image_size": 56},
        "backbone_feature_sizes": [[32, 32], [16, 16], [8, 8]],
        "fpn_hidden_size": 128,
    }
    text = {**small, "model_type": "clip_text_model", "vocab_size": 300, "projection_dim": 32}
    text |= {"intermediate_size": 32, "num_hidden_layers": 1, "max_position_embeddings": 32}
    text |= {"bos_token_id": 0, "eos_token_id": 0}
    finder = t.Sam3Config(
        vision_config=vision,
        text_config=text,
        geometry_encoder_config=layers,
        detr_encoder_config=layers,
        detr_decoder_config={**layers, "num_queries": 10},
        mask_decoder_config=small,
    )
    tracker = t.Sam3TrackerVideoConfig(
        vision_config=vision,
        prompt_encoder_config={"hidden_size": 128, "image_size": 112},
        mask_decoder_config={**small, "mlp_dim": 32, "iou_head_hidden_dim": 32},
        memory_attention_hidden_size=128,
        memory_attention_num_layers=1,
        memory_attention_feed_forward_hidden_size=32,
        memory_attention_rope_feat_sizes=[8, 8],
        memory_encoder_hidden_size=128,
        memory_encoder_output_channels=64,
        mask_downsampler_embed_dim=128,
        memory_fuser_embed_dim=128,
        memory_fuser_intermediate_dim=32,
    )
    config = t.Sam3VideoConfig(detector_config=finder, tracker_config=tracker)
    t.Sam3VideoModel(config).save_pretrained(folder)
    pictures = t.Sam3ImageProcessor(size={"height": 112, "width": 112})
    t.Sam3Processor(pictures, letters("<pad>")).save_pretrained(folder)


def learner(kind: type) -> t.PreTrainedModel:
    torch.manual_seed(1)  # with other weights, the outlines that it learns can be empty
    backbone = {
        "model_type": "rf_detr_dinov2",
        "hidden_size": 16,
        "num_attention_heads": 2,
        "num_hidden_layers": 2,
    }
    backbone |= {"image_size": 64, "patch_size": 16, "num_windows": 2, "mlp_ratio": 1}
    backbone |= {"out_features": ["stage1", "stage2"], "window_block_indexes": [0]}
    small = {"d_model": 32, "num_queries": 10, "decoder_layers": 2, "decoder_ffn_dim": 16}
    small |= {"decoder_self_attention_heads": 2, "decoder_cross_attention_heads": 2}
    small |= {"intermediate_size": 16, "c2f_num_blocks": 1, "num_labels": 3}
    return kind(t.RfDetrConfig(backbone_config=backbone, **small))


def sentence_reader(folder: Path) -> None:
    """Save something like Falcon Perception that reads letters, and often finds one more."""
    sizes = {"dim": 32, "n_layers": 2, "n_heads": 2, "n_kv_heads": 1, "head_dim": 16, "ffn_dim": 32}
    sizes |= {"vocab_size": 300, "spatial_patch_size": 16, "coord_enc_dim": 16}
    sizes |= {"coord_dec_dim": 16, "coord_out_dim": 64}
    model = Falcon(Shape.of(sizes))
    chance = torch.Generator().manual_seed(57)  # with this one, each sentence finds something
    weights = {
        name: torch.randn(one.shape, generator=chance) / 8
        for name, one in model.state_dict().items()
    }
    weights["output.weight"][model.words.middle] *= 20
    weights["output.weight"][[model.words.there, model.words.not_there]] *= 5
    folder.mkdir(exist_ok=True)
    save_file(weights, folder / "model.safetensors")
    (folder / "config.json").write_text(json.dumps(sizes))
    letters("<pad>").backend_tokenizer.save(str(folder / "tokenizer.json"))
