import { useEffect, useContext, useState, } from 'react'

import { Button, Card, Input, Modal, Text, Textarea } from "@nextui-org/react";

import ReCAPTCHA from "react-google-recaptcha";

import "../assets/style/services.css"
import { WLHeader, WLText } from '../libraries/Web-Legos/components/Text';
import { CurrentSignInContext, AuthenticationManagerContext } from '../App';
import { WLSpinnerPage } from '../libraries/Web-Legos/components/Layout';
import { GalleryBlockHeader } from '../components/Bar';
import { SiteModel } from '../libraries/Web-Legos/api/models.ts';
import { GalleryPicture } from '../api/siteModels.ts';
import { AddModelButton, ModelEditButton, ModelEditModal } from '../libraries/Web-Legos/components/Modals';
import { WLCardCarousel } from '../libraries/Web-Legos/components/Content';

export default function Gallery() {
  
  const [currentModel, setCurrentModel] = useState(new SiteModel());
  const [modelEditModalOpen, setModelEditModalOpen] = useState(false);

  const [picturesLoaded, setPicturesLoaded] = useState(false);

  const [galleryPictures, setGalleryPictures] = useState([]);

  useEffect(() => {
    GalleryPicture.getAndSet(setGalleryPictures, setPicturesLoaded);
  }, [])
  

  const {currentSignIn} = useContext(CurrentSignInContext);
  const {authenticationManager} = useContext(AuthenticationManagerContext);
  
  const [userCanEditText, setUserCanEditText] = useState(false);

  useEffect(() => {
    authenticationManager.getPermission(currentSignIn, "siteText").then(p => setUserCanEditText(p));
  }, [authenticationManager, currentSignIn]);

  function GalleryPictureCard({galleryPicture}) {
    return (
      <div className="text-center d-flex flex-column">
        <img src={galleryPicture.imageSource} alt={galleryPicture.caption || "Gallery picture"} draggable={false} style={{display: "block", width: "100%", aspectRatio: "4 / 3", objectFit: "cover"}} />
        <div className="d-flex flex-column align-items-center justify-content-center gap-2 p-3 flex-grow-1">
          <Text>{galleryPicture.caption}</Text>
          <ModelEditButton userCanEdit={userCanEditText} setCurrentModel={setCurrentModel} setEditModalOpen={setModelEditModalOpen} data={galleryPicture} model={GalleryPicture} />
        </div>
      </div>
    )
  }

  return (
    <WLSpinnerPage itemsCentered dependencies={[picturesLoaded]}>
      <ModelEditModal open={modelEditModalOpen} setOpen={setModelEditModalOpen} model={currentModel} />
      <GalleryBlockHeader />
      <section className="d-flex flex-column align-items-center justify-content-center w-100">
        <AddModelButton model={GalleryPicture} setCurrentModel={setCurrentModel} setEditModalOpen={setModelEditModalOpen} userCanEdit={userCanEditText} />
        <WLCardCarousel
          ariaLabel="Gallery"
          items={galleryPictures.map((g, i) => <GalleryPictureCard galleryPicture={g} key={i} />)}
        />
      </section>
    </WLSpinnerPage>
  )
}