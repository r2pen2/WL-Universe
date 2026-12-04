import { Modal, Text, Button, Card, Divider, Textarea, Dropdown, Checkbox, Loading } from "@nextui-org/react";
import { Component, useEffect, useState} from "react";
import LaunchIcon from '@mui/icons-material/Launch';
import { WLHeader } from "./Text";
// @ts-ignore
import React from "react";
import { SiteModel, createModel, deleteModel, sendModelData } from "../api/models.ts";
import "../assets/style/modals.css";
import { getFileNameByCurrentTime, openFileBrowser } from "../api/files";
import { UploadImageCard } from "./Images";
import { Autocomplete, IconButton, TextField } from "@mui/material";
import DeleteForeverTwoToneIcon from '@mui/icons-material/DeleteForeverTwoTone';
import FavoriteTwoToneIcon from '@mui/icons-material/FavoriteTwoTone';
import { ImageCompressor } from "../api/images";

import EditTwoToneIcon from '@mui/icons-material/EditTwoTone';
import { CmsManager, cmsAssetUrl } from "../api/cms.ts";

function cms() {
  return CmsManager.getShared();
}

/**
 * @param {boolean} open - whether modal is open
 * @param {Function} setOpen - set whether modal is open
 * @param {boolean} buttonBordered - whether to display bordered close button instead of flat
 */
export class CardModal extends Component {

  static Item({title, subtitle, href, icon}) {
    return (
      <div className="mt-2">
        <Card
          isHoverable
          isPressable
          variant="bordered"
          onPress={() => window.open(href, "_blank")}
          css={{
            flex: 1,
          }}
        >
          <Card.Body>
            <div className="d-flex flex-row align-items-center justify-content-space-between">
              {icon}
              <div className="d-flex flex-column align-items-start justify-content-center w-100">
                <Text b>
                  {title}
                </Text>
                {subtitle}
              </div>
              <LaunchIcon />
            </div>
          </Card.Body>
        </Card>
      </div>
    )
  }

  render() {
    return (
      <Modal
        closeButton
        className="mx-2"
        open={this.props.open}
        blur
        onClose={() => this.props.setOpen(false)}
      >
        <Modal.Header>
          <Text h3 size="$md" id="modal-title">
            Select a service to open the form in a new tab.
          </Text>
        </Modal.Header>
        <Modal.Body>
          <div className="d-flex flex-column">
            {this.props.children}
          </div>
        </Modal.Body>
        <Modal.Footer>
          <div className="d-flex flex-row align-items-center justify-content-center w-100">
            <Button auto flat={!this.props.buttonBordered} bordered={this.props.buttonBordered} color="error" onPress={() => this.props.setOpen(false)} >
                Close
            </Button>
          </div>
        </Modal.Footer>
      </Modal>
    )
  }
}

/**
 *
 * @param {boolean} open - whether modal is open
 * @param {Function} setOpen - set open value
 * @param {SiteModel} model - model to edit
 * @returns
 */
export function ModelEditModal({open, setOpen, model}) {

  // If this is a static model, we won't want to display order
  if (model.static) {
    const newNumbers = {...model.numbers}
    delete newNumbers.order;
    model.numbers = newNumbers;
  }

  const imageSize = 200;

  const [booleansState, setBooleansState] = useState(model.booleans);
  const [editedBooleans, setEditedBooleans] = useState({});

  const [imagesState, setImagesState] = useState(model.images);
  const [editedImages, setEditedImages] = useState({});

  const [textState, setTextState] = useState({shortStrings: model.shortStrings, longStrings: model.longStrings});
  const [editedText, setEditedText] = useState({shortStrings: {}, longStrings: {}});

  const [numbersState, setNumbersState] = useState(model.numbers);
  const [editedNumbers, setEditedNumbers] = useState({});

  const [compressing, setCompressing] = useState(false);

  /** A field's heading: the model's `fieldLabels[key]` if it has one, else the key itself. */
  const label = (key) => model.fieldLabels?.[key] || key;

  useEffect(() => {
    setImagesState(model.images);
    setEditedImages({});
    setTextState({shortStrings: model.shortStrings, longStrings: model.longStrings});
    setEditedText({shortStrings: {}, longStrings: {}});
    setNumbersState(model.numbers);
    setEditedNumbers({});
    setBooleansState(model.booleans);
    setEditedBooleans({});
  }, [open, setOpen, model])

  function ImageEdit() {


    function handleImageClick(key) {
      openFileBrowser().then(img => {
        const newEditedImages = {...editedImages};
        newEditedImages[key] = img;

        const fileReader = new FileReader();
        fileReader.onload = (e) => {
          const { result } = e.target;
          if (result) {
            const newImagesState = {...imagesState};
            newImagesState[key] = result;
            setImagesState(newImagesState);
            setEditedImages(newEditedImages);
          }
        }
        fileReader.readAsDataURL(img);
      })
    }

    if (Object.keys(model.images).length === 0) { return; }
    return Object.keys(model.images).map((imageKey, index) => {
      return (
        <div key={index} className="py-2 px-lg-5 px-2 d-flex flex-column align-items-center justify-content-center col-xl-4 col-lg-6 col-md-12">
          <Text h5>{compressing ? "Compressing..." : label(imageKey)}</Text>
          { compressing && <Loading />}
          { !compressing && imagesState[imageKey] && <img onClick={() => handleImageClick(imageKey)} className="web-legos-editable-image" src={cmsAssetUrl(imagesState[imageKey])} alt={imageKey} style={{maxHeight: imageSize, width: "100%", height: "100%", objectFit:"contain",}}/> }
          { !compressing && !imagesState[imageKey] && <UploadImageCard size={imageSize} fullSize onClick={() => handleImageClick(imageKey)}/> }
        </div>
      )
    })
  }

  function TextEdit() {

    if (Object.keys(model.shortStrings).length === 0) { return; }
    return Object.keys(model.shortStrings).map((stringKey, index) => {
      return (
        <EditableTextField textState={textState} editedText={editedText} setTextState={setTextState} setEditedText={setEditedText} stringKey={stringKey} label={label(stringKey)} options={model.shortStringOptions?.[stringKey]} type={model.shortStringTypes?.[stringKey]} key={index}/>
      )
    })
  }

  function NumbersEdit() {

    if (Object.keys(model.numbers).length === 0) { return; }
    return Object.keys(model.numbers).map((numberKey, index) => {
      return (
        <EditableNumberField numbersState={numbersState} editedNumbers={editedNumbers} setNumbersState={setNumbersState} setEditedNumbers={setEditedNumbers} numberKey={numberKey} label={label(numberKey)} decimal={Boolean(model.numberDecimals?.[numberKey])} key={index}/>
      )
    })
  }

  function BooleansEdit() {

    if (Object.keys(model.booleans).length === 0) { return; }
    return Object.keys(model.booleans).map((booleanKey, index) => {
      return (
        <EditableBooleanField booleansState={booleansState} editedBooleans={editedBooleans} setBooleansState={setBooleansState} setEditedBooleans={setEditedBooleans} booleanKey={booleanKey} label={label(booleanKey)} key={index}/>
      )
    })
  }


  function BigTextEdit() {

    if (Object.keys(model.longStrings).length === 0) { return; }
    return Object.keys(model.longStrings).map((stringKey, index) => {
      return (
        <EditableTextBlock textState={textState} editedText={editedText} setTextState={setTextState} setEditedText={setEditedText} stringKey={stringKey} label={label(stringKey)} key={index}/>
      )
    })
  }

  function handleDeleteClick(key) {
    if (key === "confirm") {
      for (const image of Object.values(model.images)) {
        if (!image) { continue; }
        const imageToDeleteFilename = image.substring(image.lastIndexOf("/") + 1);
        cms().fetch(`/delete-img?path=${model.collection}/${imageToDeleteFilename}`, {
          method: "POST",
        });
      }
      deleteModel(model.collection, model.id).then(() => window.location.reload());
    }
  }

  async function saveModelChanges() {
    const booleans = model.booleans;
    for (const key of Object.keys(booleansState)) {
      booleans[key] = booleansState[key] ? true : false;
    }
    const modelData = {
      ...booleans,
      ...imagesState,
      ...textState.shortStrings,
      ...textState.longStrings,
      ...numbersState,
    };
    for (const newImageKey of Object.keys(editedImages)) {
      const imageToReplace = model.images[newImageKey];
      const imageToReplaceFileName = imageToReplace ? imageToReplace.substring(imageToReplace.lastIndexOf("/") + 1) : null;
      const newFileName = newImageKey + getFileNameByCurrentTime(editedImages[newImageKey]);
      setCompressing(true);
      const compressedImage = await ImageCompressor.compressImage(editedImages[newImageKey]);
      setCompressing(false);
      const formData = new FormData();
      const addPath = `images/${model.collection}/${newFileName}`;
      formData.append("file", compressedImage);
      console.log(`${cms().urlFor(`/${addPath}`)}`)
      await cms().fetch(`/${addPath}`, {
        method: "POST",
        body: formData,
      });
      if (imageToReplace) {
        await cms().fetch(`/delete-img?path=${model.collection}/${imageToReplaceFileName}`, {
          method: "POST",
        });
      }
      modelData[newImageKey] = addPath;
    }
    if (!model.id) {
      createModel(model.collection, modelData).then(() => {
        window.location.reload();
      })
    } else {
      sendModelData(model.collection, model.id, modelData).then(() => {
        window.location.reload();
      });
    }
  }

  function DeleteButton() {

    // Do not allow delete if static
    if (model.static) { return; }

    return (

      <div className="d-flex flex-row col-12 py-2 justify-content-start align-items-center">
      <Dropdown>
        <Dropdown.Button flat color="error" icon={<DeleteForeverTwoToneIcon />} />
        <Dropdown.Menu
      aria-label="navbar-dropdown-menu"
      css={{
        $$dropdownMenuWidth: "340px",
        $$dropdownItemHeight: "fit-content",
        "& .nextui-dropdown-item": {
          py: "$4",
          svg: {
            color: "$secondary",
            mr: "$4",
          },
          "& .nextui-dropdown-item-content": {
            w: "100%",
            fontWeight: "$semibold",
          },
        },
      }}
      onAction={handleDeleteClick}
    >
      <Dropdown.Item
        icon={<DeleteForeverTwoToneIcon fontSize="large" style={{color: "red"}} />}
        showFullDescription
        description="Warning: This action cannot be undone."
        key="confirm"
      >
        Delete this "{model.modelName}"
      </Dropdown.Item>
      <Dropdown.Item
        icon={<FavoriteTwoToneIcon fontSize="large" style={{color: "limegreen"}} />}
        showFullDescription
        description="Oops! That's not what I meant to do."
        withDivider
        key="cancel"
      >
        Nevermind
      </Dropdown.Item>
    </Dropdown.Menu>
      </Dropdown>
    </div>
    )
  }

  return (
    <Modal
      open={open}
      closeButton
      blur
      width="100%"
      css={{marginInline:"3rem"}}
      onClose={() => setOpen(false)}
    >
      <Modal.Header className="d-flex flex-column align-items-center justify-content-start">
        { model.id && <DeleteButton /> }
        <WLHeader headerLevel={4}>
          {`${(model.id || model.static) ? "Edit" : "New"}: "${model.modelName}"`}
        </WLHeader>
      </Modal.Header>
      <Modal.Body>
        <div className="container-fluid">
          { Object.keys(model.booleans).length !== 0 && <Text h4>Booleans</Text>}
          { Object.keys(model.booleans).length !== 0 && <Divider />}
          <div className="row d-flex flex-row align-items-center justify-content-start">
            <BooleansEdit />
          </div>
          { (Object.keys(model.shortStrings).length !== 0 || Object.keys(model.longStrings).length !== 0) && <Text h4>Text</Text>}
          { (Object.keys(model.shortStrings).length !== 0 || Object.keys(model.longStrings).length !== 0) && <Divider />}
          <div className="row d-flex flex-row align-items-center justify-content-start">
            <TextEdit />
            <BigTextEdit />
          </div>
          { Object.keys(model.numbers).length !== 0 && <Text h4>Numbers</Text>}
          { Object.keys(model.numbers).length !== 0 && <Divider />}
          <div className="row d-flex flex-row align-items-center justify-content-start">
            <NumbersEdit />
          </div>
          { Object.keys(model.images).length !== 0 && <Text h4>Images</Text>}
          { Object.keys(model.images).length !== 0 && <Divider />}
          <div className="row d-flex flex-row align-items-center justify-content-start">
            <ImageEdit />
          </div>
        </div>
      </Modal.Body>
      <Modal.Footer className="container-fluid d-flex flex-column align-items-center">
        <div className="row w-100 d-flex flex-row justify-content-end">
          <div className="col-lg-6 py-2 col-md-12 d-flex flex-row justify-content-end">
            <Button flat style={{width: "100%"}} color="" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
          <div className="col-lg-6 py-2 col-md-12 d-flex flex-row justify-content-end">
            <Button flat style={{width: "100%"}} color="success" onClick={saveModelChanges}>Save</Button>
          </div>
        </div>
      </Modal.Footer>
    </Modal>
  )
}

/**
 * A one-line text field for a model's short string, as an Autocomplete over `options`
 * (the model's `shortStringOptions[stringKey]`, or none). New values are always allowed;
 * typing one that matches an option apart from case or surrounding spaces saves the
 * option's spelling.
 */
function EditableTextField({setTextState, setEditedText, stringKey, textState, editedText, options = [], label, type}) {

  const [currentText, setCurrentText] = useState(textState.shortStrings[stringKey] ? textState.shortStrings[stringKey] : "");

  function normalize(value) {
    const trimmed = (value || "").trim();
    const match = options.find(o => o.toLowerCase() === trimmed.toLowerCase());
    return match !== undefined ? match : value;
  }

  function saveChanges(value = currentText) {
    const text = normalize(value);
    setCurrentText(text);
    const newTextState = {...textState};
    newTextState.shortStrings[stringKey] = text;
    const newEditedText = {...editedText};
    newEditedText.shortStrings[stringKey] = text;
    setTextState(newTextState);
    setEditedText(newEditedText);
  }

  return (
    <div className="py-2 d-flex flex-column align-items-center justify-content-center col-lg-4 col-md-6 col-sm-12">
      <Text h5>{label || stringKey}</Text>
      {type ? (
        // A typed input (the model's `shortStringTypes[key]`, e.g. "datetime-local" or "url"), saved on blur.
        <TextField aria-label={label || stringKey} type={type} style={{width: "100%"}} value={currentText} onChange={(e) => setCurrentText(e.target.value)} onBlur={() => saveChanges()} />
      ) : (
      <Autocomplete
        freeSolo
        openOnFocus
        options={options}
        style={{width: "100%"}}
        inputValue={currentText}
        onInputChange={(e, value) => setCurrentText(value)}
        onChange={(e, value) => saveChanges(value || "")}
        onBlur={() => saveChanges()}
        componentsProps={{popper: {style: {zIndex: 10000}}}}
        renderInput={(params) => <TextField {...params} aria-label="text-edit" />}
      />
      )}
    </div>
  )
}


/** A number input. `decimal` (the model's `numberDecimals[key]`, e.g. a price) keeps fractions; others are whole numbers. */
function EditableNumberField({setNumbersState, setEditedNumbers, numberKey, numbersState, editedNumbers, label, decimal = false}) {

  const [currentNumber, setCurrentNumber] = useState(numbersState[numberKey] ? numbersState[numberKey] : "");

  function handleNumbersChange(e) {
    const num = decimal ? parseFloat(e.target.value) : parseInt(e.target.value);
    setCurrentNumber(isNaN(num) ? null : num);
  }

  function saveChanges() {
    const newNumbersState = {...numbersState};
    newNumbersState[numberKey] = currentNumber;
    const newEditedNumbers = {...editedNumbers};
    newEditedNumbers[numberKey] = currentNumber;
    setNumbersState(newNumbersState);
    setEditedNumbers(newEditedNumbers);
  }

  function checkEnter(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      saveChanges();
    }
  }

  return (
    <div className="py-2 d-flex flex-column align-items-center justify-content-center col-lg-4 col-md-6 col-sm-12">
      <Text h5>{label || numberKey}</Text>
      <TextField aria-label="number-edit" type="number" inputProps={decimal ? { step: "0.01", min: "0" } : undefined} style={{width: "100%"}} value={currentNumber ? currentNumber : ""} onChange={handleNumbersChange} onBlur={saveChanges} onKeyDown={checkEnter}/>
    </div>
  )
}


function EditableBooleanField({setBooleansState, setEditedBooleans, booleanKey, booleansState, editedBooleans, label}) {

  const [currentBoolean, setCurrentBoolean] = useState(booleansState[booleanKey] ? booleansState[booleanKey] : "");


  function handleBooleansChange(b) {
    setCurrentBoolean(b);
    const newBooleansState = {...booleansState};
    newBooleansState[booleanKey] = b;
    const newEditedBooleans = {...editedBooleans};
    newEditedBooleans[booleanKey] = b;
    setBooleansState(newBooleansState);
    setEditedBooleans(newEditedBooleans);
  }

  return (
    <div className="py-2 d-flex flex-column align-items-center justify-content-center col-lg-3 col-md-4 col-sm-6">
      <Text h5>{label || booleanKey}</Text>
      <Checkbox isSelected={currentBoolean} onChange={handleBooleansChange}/>
    </div>
  )
}

function EditableTextBlock({setTextState, setEditedText, stringKey, textState, editedText, label}) {

  const [currentText, setCurrentText] = useState(textState.longStrings[stringKey] ? textState.longStrings[stringKey] : "");

  function handleTextChange(e) {
    setCurrentText(e.target.value);
  }

  function saveChanges() {
    const newTextState = {...textState};
    newTextState.longStrings[stringKey] = currentText;
    const newEditedText = {...editedText};
    newEditedText.longStrings[stringKey] = currentText;
    setTextState(newTextState);
    setEditedText(newEditedText);
  }

  function checkEnter(e) {
    // Enter saves; Shift+Enter adds a new line.
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      saveChanges();
    }
  }

  return (
    <div className="py-2 d-flex flex-column align-items-center justify-content-center col-lg-4 col-md-6 col-sm-12">
      <Text h5>{label || stringKey}</Text>
      <Textarea aria-label="text-edit" fullWidth style={{width: "100%"}} value={currentText} onChange={handleTextChange} onBlur={saveChanges} onKeyDown={checkEnter}/>
    </div>
  )
}

/**
 * Component for opening model adder
 * @param {boolean} userCanEdit - whether current user can edit this model type
 * @param {SiteModel} model - model to create
 * @param {Function} setCurrentModel - current model setter function
 * @param {Function} setEditModalOpen - edit modal open setter function
 */
export function AddModelButton({userCanEdit, model, setCurrentModel, setEditModalOpen, buttonComponent}) {

  const modelInstance = new model();

  function handleClick() {
    setCurrentModel(modelInstance);
    setEditModalOpen(true);
  }

  if (buttonComponent) {
    return userCanEdit && React.cloneElement(buttonComponent, {onClick: handleClick});
  }

  return userCanEdit && <Button className="my-2" flat onClick={handleClick}>New "{modelInstance.modelName}"</Button>;
}

/**
 * Component for opening model edit modal
 * @param {boolean} userCanEdit - whether current user can edit this model type
 * @param {boolean} solid - whether display button as solid
 * @param {SiteModel} model - model to edit
 * @param {any} data - current model data
 * @param {Function} setCurrentModel - current model setter function
 * @param {Function} setEditModalOpen - edit modal open setter function
 * @param {boolean} small - whether to just display icon
 */
export function ModelEditButton({small, solid, userCanEdit, model, data, setCurrentModel, setEditModalOpen, buttonComponent}) {

  const modelInstance = new model();

  function handleClick() {
    setCurrentModel(modelInstance.fromFirestore(data));
    setEditModalOpen(true);
  }

  const editText = modelInstance.static ? modelInstance.editText : "Edit";

  if (buttonComponent) {
    return userCanEdit && React.cloneElement(buttonComponent, {onClick: handleClick});
  }

  if (small) {
    return userCanEdit && <div className="m-2 d-flex flex-row align-items-center justify-content-center"><IconButton onClick={handleClick}><EditTwoToneIcon /></IconButton></div>
  }

  return userCanEdit && <Button className="my-2" flat={!solid} onClick={handleClick}>{editText}</Button>;
}
